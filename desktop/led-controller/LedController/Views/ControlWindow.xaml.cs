using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using LedController.Models;
using LedController.Services;
using MessageBox = System.Windows.MessageBox;

namespace LedController.Views;

/// <summary>
/// The operator-facing UI, always on the PC's primary monitor. Selecting an item here
/// only previews it locally (PreviewImage/PreviewVideo below) — nothing reaches the LED
/// panel (DisplayWindow, secondary monitor) until "Enviar para tela 2" is pressed, so the
/// operator always confirms what's about to go out before the audience sees it.
///
/// The media list shows single assets and whole folders (uploaded on the web as a folder):
/// a folder is one row and plays on the panel as a slideshow loop.
/// </summary>
public partial class ControlWindow : Window
{
    private readonly Func<DisplayWindow> _createDisplay;
    private readonly MediaSyncService _sync;
    private List<EventDto> _events = new();
    private DisplayWindow _display;
    private bool _displayClosed;
    private bool _fillMode;
    private bool _muted;
    private bool _loopVideo;
    private MediaAssetDto? _sentAsset; // single asset currently live on the panel, if any
    private PlaylistEntry? _sentFolder; // folder currently looping on the panel, if any
    private List<PlaylistEntry> _entries = new();
    private string? _previewKey; // entry currently previewed — avoids restarting the preview on every sync
    private string? _syncProgress;
    private readonly SortedSet<string> _skippedInLoop = new(); // folder items that failed to open (shown only here)
    private readonly VlcVideo _preview;
    private readonly PlayerSettings _settings = PlayerSettings.Load();
    private readonly DispatcherTimer _progressTimer = new() { Interval = TimeSpan.FromMilliseconds(250) };
    private Slider? _draggingSlider; // seek bar the operator is holding — not overwritten by the timer
    private bool _updatingSliders;   // the timer is moving the bars (not the operator)
    private int _previewToken;       // drops a background photo decode that finished after another selection
    private static readonly int[] AudioDelayOptions = { 0, 20, 40, 60, 80, 100, 150, 200, 300 };
    private static readonly int[] SlideSecondsOptions = { 3, 5, 8, 10, 15, 20, 30 };

    private static string EntryKey(PlaylistEntry e) => e.IsFolder ? "folder:" + e.Name : "asset:" + e.Asset!.Id;

    private TimeSpan SlideDuration =>
        TimeSpan.FromSeconds(SlideDurationSelector.SelectedItem is int sec ? sec : 8);

    public ControlWindow(DisplayWindow display, Func<DisplayWindow> createDisplay, MediaSyncService sync, string deviceName)
    {
        InitializeComponent();
        _display = display;
        _createDisplay = createDisplay;
        _sync = sync;
        DeviceNameText.Text = deviceName;
        // Auto-generated at build time (LedController.csproj) — never hand-typed, so
        // it's always a clear, unambiguous signal of exactly which build is running.
        var version = Assembly.GetExecutingAssembly().GetName().Version;
        AppVersionText.Text = version == null ? "" : $"v{version.Major}.{version.Minor}.{version.Build}";

        _sync.Synced += OnSynced;
        _sync.SyncFailed += OnSyncFailed;
        _sync.Progress += text => Dispatcher.BeginInvoke(() =>
        {
            _syncProgress = text;
            UpdateOfflineStatus();
        });

        // Preview decodes with the same engine as the panel, so "plays in the preview" means
        // "will play on the panel". Smaller frames: it's a thumbnail-sized view.
        _preview = new VlcVideo(PreviewVideo, 960, 540, audio: false); // preview never makes sound
        _preview.Ended += () => { if (PreviewVideo.Visibility == Visibility.Visible) _preview.Restart(); };
        _preview.Failed += () =>
        {
            PreviewVideo.Visibility = Visibility.Collapsed;
            PreviewIdleText.Text = "⚠ Este arquivo não pôde ser aberto (arquivo corrompido ou incompleto). Reenvie a mídia.";
            PreviewIdleText.Visibility = Visibility.Visible;
            SendToDisplayButton.IsEnabled = false;
        };
        Closed += (_, _) => { _progressTimer.Stop(); _preview.Dispose(); };

        AudioDelaySelector.ItemsSource = AudioDelayOptions;
        AudioDelaySelector.ItemStringFormat = "{0} ms";
        AudioDelaySelector.SelectedItem = AudioDelayOptions.OrderBy(v => Math.Abs(v - _settings.AudioDelayMs)).First();

        _progressTimer.Tick += (_, _) => UpdateSeekBars();
        _progressTimer.Start();

        SlideDurationSelector.ItemsSource = SlideSecondsOptions;
        SlideDurationSelector.ItemStringFormat = "{0} s";
        SlideDurationSelector.SelectedItem = 8;

        HookDisplayClosed();
        if (_sync.LastResult is { } last) OnSynced(last);
    }

    // The operator may close the panel window (e.g. to free the LED screen between
    // shows) without closing this control window — once gone, there's nothing left to
    // drive, so the playback controls are disabled instead of throwing, and "Reabrir
    // tela 2" becomes the only way back in.
    private void HookDisplayClosed()
    {
        _display.Video.AudioDelayMs = _settings.AudioDelayMs;
        _display.SlideChanged += OnSlideChanged;
        _display.SlideSkipped += name => Dispatcher.BeginInvoke(() => _skippedInLoop.Add(name));
        _display.PlaybackFailed += name =>
        {
            ClearLive();
            AudioStatusText.Text = $"⚠ Não foi possível reproduzir no painel: {name}";
        };
        _display.Closed += (_, _) =>
        {
            _displayClosed = true;
            _sentFolder = null;
            _sentAsset = null;
            StopButton.IsEnabled = false;
            BlackButton.IsEnabled = false;
            LogoButton.IsEnabled = false;
            FillToggleButton.IsEnabled = false;
            SendToDisplayButton.IsEnabled = false;
            CloseDisplayButton.IsEnabled = false;
            ReopenDisplayButton.IsEnabled = true;
        };
    }

    // Folder slideshow progress, shown under the preview while a loop is live.
    private void OnSlideChanged(int index, int total, string name)
    {
        Dispatcher.BeginInvoke(() =>
        {
            if (_sentFolder == null) return;
            var mute = _muted ? " · 🔇 mudo" : "";
            var skipped = _skippedInLoop.Count == 0 ? ""
                : $"\n⚠ {_skippedInLoop.Count} mídia(s) pulada(s) por não abrir: {string.Join(", ", _skippedInLoop.Take(3))}{(_skippedInLoop.Count > 3 ? "…" : "")}";
            AudioStatusText.Text = $"🔁 Loop \"{_sentFolder.Name}\": {index + 1} de {total} — {name}{mute}{skipped}";
        });
    }

    private void OnSynced(SyncResponse result)
    {
        Dispatcher.Invoke(() =>
        {
            SyncStatusText.Text = $"Sincronizado às {DateTime.Now:HH:mm:ss}";
            _events = result.Events.OrderBy(ev => ev.StartAt ?? DateTime.MaxValue).ToList();

            var previouslySelected = EventSelector.SelectedItem as EventDto;
            EventSelector.ItemsSource = _events;
            EventSelector.DisplayMemberPath = nameof(EventDto.Name);

            if (previouslySelected != null)
            {
                var stillThere = _events.FirstOrDefault(e => e.Id == previouslySelected.Id);
                EventSelector.SelectedItem = stillThere ?? _events.FirstOrDefault();
            }
            else if (_events.Count > 0)
            {
                EventSelector.SelectedIndex = 0;
            }
            UpdateOfflineStatus();
        });
    }

    private void OnSyncFailed(Exception ex)
    {
        Dispatcher.Invoke(() => SyncStatusText.Text = $"Falha na sincronização (usando cache local): {ex.Message}");
    }

    // "Mídias no PC: 10 de 12" for the selected event + live download progress, so the
    // operator knows before the show whether everything is already available offline.
    private void UpdateOfflineStatus()
    {
        if (EventSelector.SelectedItem is not EventDto ev)
        {
            OfflineStatusText.Text = _syncProgress ?? "";
            return;
        }
        var total = ev.MediaAssets.Count;
        var cached = ev.MediaAssets.Count(_sync.IsCached);
        string text;
        if (total == 0) text = "Nenhuma mídia cadastrada para este evento.";
        else if (cached == total) text = $"✅ Todas as {total} mídia(s) deste evento estão no PC — funciona sem internet.";
        else text = $"⏳ Mídias no PC: {cached} de {total}. Mantenha a internet ligada até baixar tudo.";
        if (_syncProgress != null) text += $"  ({_syncProgress})";
        OfflineStatusText.Text = text;
    }

    private void EventSelector_SelectionChanged(object sender, System.Windows.Controls.SelectionChangedEventArgs e)
    {
        var selected = EventSelector.SelectedItem as EventDto;
        RebuildEntries(selected);
        UpdateOfflineStatus();

        SpotifyPlaylistList.ItemsSource = selected?.SpotifyPlaylists;
        SpotifyPlaylistsEmptyText.Visibility = (selected?.SpotifyPlaylists?.Count ?? 0) == 0
            ? Visibility.Visible
            : Visibility.Collapsed;
    }

    // Rebuilds the list (single assets + folders), keeping the operator's current selection
    // across a sync (same entry key) so the preview doesn't jump around every 2 minutes.
    private void RebuildEntries(EventDto? ev)
    {
        var selectedKey = MediaList.SelectedItem is PlaylistEntry cur ? EntryKey(cur) : null;
        _entries = ev == null ? new() : PlaylistEntry.Build(ev.MediaAssets, _sync.IsCached);
        MediaList.ItemsSource = _entries;
        if (selectedKey != null)
            MediaList.SelectedItem = _entries.FirstOrDefault(x => EntryKey(x) == selectedKey);
    }

    // Reordering only changes the in-memory list backing this session's ListBox/playback
    // order — there's no API yet to persist a custom order back to the server, so the
    // next event switch will reset it to whatever order the event's mediaAssets came back in.
    private void MoveUp_Click(object sender, RoutedEventArgs e) => MoveEntry(sender, -1);
    private void MoveDown_Click(object sender, RoutedEventArgs e) => MoveEntry(sender, 1);

    private void MoveEntry(object sender, int delta)
    {
        if (sender is not FrameworkElement { Tag: PlaylistEntry entry }) return;

        var idx = _entries.IndexOf(entry);
        var newIdx = idx + delta;
        if (idx < 0 || newIdx < 0 || newIdx >= _entries.Count) return;

        (_entries[idx], _entries[newIdx]) = (_entries[newIdx], _entries[idx]);

        // ListBox doesn't observe in-place List<T> mutations — force it to re-read.
        MediaList.ItemsSource = null;
        MediaList.ItemsSource = _entries;
        MediaList.SelectedItem = entry;
    }

    private void MediaList_SelectionChanged(object sender, System.Windows.Controls.SelectionChangedEventArgs e)
    {
        if (MediaList.SelectedItem is not PlaylistEntry entry)
        {
            _previewKey = null;
            SlideDurationPanel.Visibility = Visibility.Collapsed;
            LoopVideoButton.Visibility = Visibility.Collapsed;
            SendToDisplayButton.Content = "Enviar para tela 2 →";
            ShowPreviewIdle();
            SendToDisplayButton.IsEnabled = false;
            return;
        }

        SlideDurationPanel.Visibility = entry.IsFolder ? Visibility.Visible : Visibility.Collapsed;
        LoopVideoButton.Visibility = !entry.IsFolder && entry.Asset?.MediaType == "video" ? Visibility.Visible : Visibility.Collapsed;
        var key = EntryKey(entry);
        var cached = entry.Assets.Where(_sync.IsCached).ToList();

        if (cached.Count == 0)
        {
            if (_previewKey != key)
            {
                var msg = entry.IsFolder
                    ? $"Nenhuma mídia da pasta \"{entry.Name}\" foi baixada para este PC ainda. Aguarde a sincronização."
                    : $"\"{entry.Name}\" ainda não foi baixado para este PC. Aguarde a próxima sincronização.";
                MessageBox.Show(this, msg, "Mídia não disponível offline", MessageBoxButton.OK, MessageBoxImage.Warning);
            }
            _previewKey = key;
            ShowPreviewIdle();
            SendToDisplayButton.IsEnabled = false;
            return;
        }

        // Same entry still selected after a sync: keep the running preview as is.
        if (_previewKey != key) ShowPreviewAsset(cached[0]);
        _previewKey = key;

        if (entry.IsFolder)
        {
            SendToDisplayButton.Content = cached.Count < entry.Assets.Count
                ? $"Tocar loop na tela 2 ({cached.Count} de {entry.Assets.Count} baixadas) →"
                : $"Tocar loop na tela 2 ({cached.Count} mídias) →";
        }
        else
        {
            SendToDisplayButton.Content = "Enviar para tela 2 →";
        }
        SendToDisplayButton.IsEnabled = !_displayClosed;
    }

    private void ShowPreviewIdle()
    {
        _previewToken++;
        _preview.Stop();
        PreviewVideo.Visibility = Visibility.Collapsed;
        PreviewImage.Visibility = Visibility.Collapsed;
        PreviewIdleText.Text = "Selecione uma mídia à esquerda para pré-visualizar";
        PreviewIdleText.Visibility = Visibility.Visible;
    }

    private void ShowPreviewAsset(MediaAssetDto asset)
    {
        PreviewIdleText.Visibility = Visibility.Collapsed;
        var path = _sync.GetCachedPath(asset);

        if (asset.MediaType == "image")
        {
            _preview.Stop();
            PreviewVideo.Visibility = Visibility.Collapsed;
            // Decoded off the UI thread: a 10 MB photo took 0.1–0.3 s and froze the video
            // playing on tela 2 meanwhile (the same thread paints the panel's frames).
            var token = ++_previewToken;
            Task.Run(() => ImageLoader.Load(path, 1600)).ContinueWith(t =>
            {
                if (token != _previewToken) return; // operator already picked something else
                if (t.IsFaulted)
                {
                    ShowPreviewIdle();
                    PreviewIdleText.Text = "⚠ Esta foto não pôde ser aberta (formato não suportado ou arquivo corrompido). Reenvie em JPG.";
                    SendToDisplayButton.IsEnabled = false;
                    return;
                }
                PreviewImage.Source = t.Result;
                PreviewImage.Visibility = Visibility.Visible;
            }, TaskScheduler.FromCurrentSynchronizationContext());
        }
        else
        {
            // Video and audio-only assets both use the preview MediaElement, always muted —
            // this preview is just to confirm the right file/frame, not to hear it locally.
            _previewToken++;
            PreviewImage.Visibility = Visibility.Collapsed;
            PreviewVideo.Visibility = Visibility.Visible;
            _preview.Play(path);
        }
    }

    private void SendToDisplayButton_Click(object sender, RoutedEventArgs e)
    {
        if (_displayClosed) return;
        if (MediaList.SelectedItem is not PlaylistEntry entry) return;

        if (entry.IsFolder)
        {
            // Only what is already on disk goes into the loop — never waits on the network.
            var items = entry.Assets.Where(_sync.IsCached).Select(a => (a, _sync.GetCachedPath(a))).ToList();
            if (items.Count == 0) return;
            _sentAsset = null;
            _sentFolder = entry;
            _skippedInLoop.Clear();
            _display.PlaySlideshow(items, SlideDuration);
            UpdateAudioStatus();
            return;
        }

        var asset = entry.Asset!;
        if (!_sync.IsCached(asset)) return;
        _sentFolder = null;
        _display.ShowAsset(asset, _sync.GetCachedPath(asset));
        _sentAsset = asset;
        UpdateAudioStatus();
    }

    // Applies immediately, also to a video already playing on the panel.
    private void LoopVideoButton_Click(object sender, RoutedEventArgs e)
    {
        _loopVideo = !_loopVideo;
        LoopVideoButton.Content = _loopVideo ? "🔁 Repetir vídeo: sim" : "🔁 Repetir vídeo: não";
        if (!_displayClosed) _display.LoopSingleVideo = _loopVideo;
        UpdateAudioStatus();
    }

    // ---- Progress / seek bars ----

    private void UpdateSeekBars()
    {
        _updatingSliders = true;
        try { UpdateSeekBarsCore(); } finally { _updatingSliders = false; }
    }

    // Keyboard arrows / accessibility tools move the bar without a mouse: seek right away.
    // (Mouse drags seek once, on release — see the MouseUp handlers.)
    private void SeekSlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (_updatingSliders || _draggingSlider == sender) return;
        if (sender == PreviewSeekSlider) _preview.SeekTo(e.NewValue);
        else if (sender == LiveSeekSlider && !_displayClosed) _display.Video.SeekTo(e.NewValue);
    }

    private void UpdateSeekBarsCore()
    {
        // Preview (silent, local only)
        var previewOn = PreviewVideo.Visibility == Visibility.Visible && _preview.HasMedia && _preview.LengthMs > 0;
        PreviewSeekPanel.Visibility = previewOn ? Visibility.Visible : Visibility.Collapsed;
        if (previewOn)
        {
            if (_draggingSlider != PreviewSeekSlider) PreviewSeekSlider.Value = Fraction(_preview.TimeMs, _preview.LengthMs);
            PreviewTimeText.Text = $"{FormatTime(_preview.TimeMs)} / {FormatTime(_preview.LengthMs)}";
        }

        // What's live on tela 2 (video, video slide of a folder loop, or audio)
        var live = _displayClosed ? null : _display.Video;
        var liveOn = live is { HasMedia: true } && live.LengthMs > 0;
        LiveSeekPanel.Visibility = liveOn ? Visibility.Visible : Visibility.Collapsed;
        if (liveOn)
        {
            if (_draggingSlider != LiveSeekSlider) LiveSeekSlider.Value = Fraction(live!.TimeMs, live.LengthMs);
            LiveTimeText.Text = live!.HasEnded
                ? $"fim / {FormatTime(live.LengthMs)}"
                : $"{FormatTime(live.TimeMs)} / {FormatTime(live.LengthMs)}";
        }
    }

    private static double Fraction(long time, long length) => length <= 0 ? 0 : Math.Clamp((double)time / length, 0, 1);

    private static string FormatTime(long ms)
    {
        var t = TimeSpan.FromMilliseconds(Math.Max(0, ms));
        return t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"mm\:ss");
    }

    private void SeekSlider_MouseDown(object sender, System.Windows.Input.MouseButtonEventArgs e) => _draggingSlider = sender as Slider;

    private void PreviewSeekSlider_MouseUp(object sender, System.Windows.Input.MouseButtonEventArgs e)
    {
        _draggingSlider = null;
        _preview.SeekTo(PreviewSeekSlider.Value);
    }

    // Jumps the panel's video/audio itself (what the audience sees/hears).
    private void LiveSeekSlider_MouseUp(object sender, System.Windows.Input.MouseButtonEventArgs e)
    {
        _draggingSlider = null;
        if (!_displayClosed) _display.Video.SeekTo(LiveSeekSlider.Value);
    }

    private void AudioDelaySelector_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (AudioDelaySelector.SelectedItem is not int ms) return;
        _settings.AudioDelayMs = ms;
        _settings.Save();
        if (!_displayClosed) _display.Video.AudioDelayMs = ms;
    }

    private void SlideDurationSelector_SelectionChanged(object sender, System.Windows.Controls.SelectionChangedEventArgs e)
    {
        if (!_displayClosed && _sentFolder != null) _display.SetSlideDuration(SlideDuration);
    }

    private void MuteButton_Click(object sender, RoutedEventArgs e)
    {
        _muted = !_muted;
        MuteButton.Content = _muted ? "🔇 Desmutar" : "🔊 Mutar";
        if (!_displayClosed) _display.IsMuted = _muted;
        UpdateAudioStatus();
    }

    private void UpdateAudioStatus()
    {
        if (_sentFolder != null)
        {
            AudioStatusText.Text = _muted
                ? $"🔁 Loop \"{_sentFolder.Name}\" em exibição — 🔇 mudo"
                : $"🔁 Loop \"{_sentFolder.Name}\" em exibição";
        }
        else if (_sentAsset == null)
        {
            AudioStatusText.Text = "— Nada em exibição no painel";
        }
        else if (_sentAsset.MediaType == "image")
        {
            AudioStatusText.Text = "— Sem áudio (imagem em exibição)";
        }
        else
        {
            AudioStatusText.Text = (_muted ? "🔇 Mudo — painel sem som" : "🔊 Áudio tocando no painel")
                + (_sentAsset.MediaType == "video" && _loopVideo ? " · 🔁 repetindo" : "");
        }
    }

    private void ClearLive()
    {
        _sentAsset = null;
        _sentFolder = null;
        UpdateAudioStatus();
    }

    private void StopButton_Click(object sender, RoutedEventArgs e)
    {
        if (_displayClosed) return;
        _display.ShowIdle();
        ClearLive();
    }

    private void BlackButton_Click(object sender, RoutedEventArgs e)
    {
        if (_displayClosed) return;
        _display.ShowBlack();
        ClearLive();
    }

    private void LogoButton_Click(object sender, RoutedEventArgs e)
    {
        if (_displayClosed) return;
        _display.ShowLogo();
        ClearLive();
    }

    private void FillToggleButton_Click(object sender, RoutedEventArgs e)
    {
        _fillMode = !_fillMode;
        FillToggleButton.Content = _fillMode ? "Preenchendo tela (zoom) ✓" : "Preencher tela (zoom)";
        if (!_displayClosed) _display.SetFillMode(_fillMode);
    }

    private async void SyncNowButton_Click(object sender, RoutedEventArgs e)
    {
        SyncStatusText.Text = "Sincronizando...";
        await _sync.SafeSyncOnce();
    }

    private void CloseDisplayButton_Click(object sender, RoutedEventArgs e)
    {
        _display.Close();
    }

    private void ReopenDisplayButton_Click(object sender, RoutedEventArgs e)
    {
        _display = _createDisplay();
        HookDisplayClosed();
        _display.SetFillMode(_fillMode);
        _display.IsMuted = _muted;
        _display.LoopSingleVideo = _loopVideo;
        _display.Show();
        _display.ShowIdle();
        ClearLive();

        _displayClosed = false;
        StopButton.IsEnabled = true;
        BlackButton.IsEnabled = true;
        LogoButton.IsEnabled = true;
        FillToggleButton.IsEnabled = true;
        SendToDisplayButton.IsEnabled = MediaList.SelectedItem is PlaylistEntry;
        CloseDisplayButton.IsEnabled = true;
        ReopenDisplayButton.IsEnabled = false;
    }
}
