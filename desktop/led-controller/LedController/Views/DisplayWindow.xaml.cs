using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using LedController.Models;
using LedController.Services;
using Point = System.Windows.Point;
using Size = System.Windows.Size;

namespace LedController.Views;

/// <summary>
/// The LED panel itself, driven as a secondary Windows monitor. Always fullscreen,
/// borderless, topmost — behaves like a conventional "telão" display: whatever is
/// selected on ControlWindow (the operator's primary-monitor UI) shows up here.
/// Positioning onto the actual secondary screen happens in App.xaml.cs (PlaceOnScreen).
/// </summary>
public partial class DisplayWindow : Window
{
    private System.Windows.Forms.Screen? _targetScreen;
    private bool _fillMode;
    private Size? _videoNaturalSize;
    private readonly VlcVideo _video;

    // Photos are decoded at most this big (panel resolution is ≤ this) — see ImageLoader.
    private const int MaxImageSide = 2560;
    // Next folder photo, decoded in the background while the current item is on screen, so
    // changing slides never stalls the UI thread (which also paints video frames).
    private (string Path, Task<BitmapSource> Task)? _preload;

    /// <summary>The panel's player — the control window reads progress/seeks through it.</summary>
    public VlcVideo Video => _video;

    // Folder slideshow state (PlaySlideshow): images stay on screen for _slideDuration,
    // videos play to the end; after the last item it starts over — loops until the operator
    // sends something else / stops.
    private List<(MediaAssetDto Asset, string Path)> _slides = new();
    private int _slideIndex;
    private int _consecutiveFailures;
    private TimeSpan _slideDuration = TimeSpan.FromSeconds(8);
    private readonly DispatcherTimer _slideTimer = new();

    /// <summary>Raised when the slideshow moves to another item: (index, total, name).</summary>
    public event Action<int, int, string>? SlideChanged;

    public bool IsSlideshowRunning => _slides.Count > 0;

    /// <summary>When on, a single video sent from the control window rewinds and plays again at the end.</summary>
    public bool LoopSingleVideo { get; set; }

    /// <summary>A video/audio file sent to the panel couldn't be played (file name).</summary>
    public event Action<string>? PlaybackFailed;

    /// <summary>A folder item couldn't be played and was skipped (file name). The panel itself
    /// never shows an error — the loop just moves on; only the operator screen is told.</summary>
    public event Action<string>? SlideSkipped;

    public DisplayWindow()
    {
        InitializeComponent();
        _video = new VlcVideo(VideoDisplay);
        _video.SizeChanged += () =>
        {
            _videoNaturalSize = _video.NaturalSize;
            ApplyZoom(VideoDisplay, _videoNaturalSize);
        };
        _video.Opened += () => _consecutiveFailures = 0;
        _video.Ended += () =>
        {
            if (IsSlideshowRunning) { NextSlide(); return; }
            if (LoopSingleVideo && VideoDisplay.Visibility == Visibility.Visible) _video.Restart();
        };
        _video.Failed += () =>
        {
            if (IsSlideshowRunning) { SlideFailed(); return; }
            var name = System.IO.Path.GetFileName(_video.CurrentPath ?? "");
            ShowIdle();
            PlaybackFailed?.Invoke(name);
        };
        _slideTimer.Tick += (_, _) => { _slideTimer.Stop(); NextSlide(); };
        Closed += (_, _) => { StopSlideshow(); _video.Dispose(); };
    }

    /// <summary>
    /// Plays every item of a folder back-to-back, in a loop. Only already-downloaded files
    /// are passed in (ControlWindow filters by MediaSyncService.IsCached), so this never
    /// touches the network.
    /// </summary>
    public void PlaySlideshow(IReadOnlyList<(MediaAssetDto Asset, string Path)> items, TimeSpan imageDuration)
    {
        StopSlideshow();
        _slides = items.Where(i => i.Asset.MediaType is "image" or "video").ToList();
        if (_slides.Count == 0) { ShowIdle(); return; }
        _slideDuration = imageDuration;
        _slideIndex = 0;
        _consecutiveFailures = 0;
        ShowSlide();
    }

    /// <summary>Changes how long each photo stays on screen (applies from the next photo).</summary>
    public void SetSlideDuration(TimeSpan duration) => _slideDuration = duration;

    private void StopSlideshow()
    {
        _slideTimer.Stop();
        _slides = new();
        _preload = null;
    }

    private void PreloadNext()
    {
        if (_slides.Count < 2) return;
        var (asset, path) = _slides[(_slideIndex + 1) % _slides.Count];
        if (asset.MediaType != "image" || _preload?.Path == path) return;
        _preload = (path, Task.Run(() => ImageLoader.Load(path, MaxImageSide)));
    }

    private void NextSlide()
    {
        if (!IsSlideshowRunning) return;
        _slideIndex = (_slideIndex + 1) % _slides.Count;
        ShowSlide();
    }

    // A file that can't be opened is skipped; if every item fails in a row, stop instead of
    // spinning forever on a broken folder.
    private void SlideFailed()
    {
        if (!IsSlideshowRunning) return;
        SlideSkipped?.Invoke(_slides[_slideIndex].Asset.Name);
        _consecutiveFailures++;
        if (_consecutiveFailures >= _slides.Count)
        {
            StopSlideshow();
            ShowIdle();
            PlaybackFailed?.Invoke("nenhuma mídia da pasta pôde ser aberta");
            return;
        }
        NextSlide();
    }

    private void ShowSlide()
    {
        var (asset, path) = _slides[_slideIndex];
        SlideChanged?.Invoke(_slideIndex, _slides.Count, asset.Name);
        if (asset.MediaType == "image")
        {
            try
            {
                ShowImageCore(path);
                _consecutiveFailures = 0;
            }
            catch
            {
                SlideFailed();
                return;
            }
            _slideTimer.Interval = _slideDuration;
            _slideTimer.Start();
            PreloadNext();
        }
        else if (_slides.Count == 1 && _video.CurrentPath == path && VideoDisplay.Visibility == Visibility.Visible)
        {
            // Single-video folder: just rewind instead of reloading the file.
            _video.Restart();
        }
        else
        {
            PlayVideoCore(path);
        }
        if (asset.MediaType != "image") PreloadNext();
    }

    // Uses the background-decoded copy when it's ready; otherwise decodes now. ImageLoader reads
    // the file fully and releases it (the background sync must be able to replace/delete it).
    private BitmapSource LoadBitmap(string path)
    {
        if (_preload is { } p && p.Path == path && p.Task.IsCompletedSuccessfully)
        {
            _preload = null;
            return p.Task.Result;
        }
        return ImageLoader.Load(path, MaxImageSide);
    }

    public void PlaceOnScreen(System.Windows.Forms.Screen screen)
    {
        _targetScreen = screen;
        WindowState = WindowState.Normal;
        WindowStartupLocation = WindowStartupLocation.Manual;

        // Rough placement in WPF's DPI-scaled units, just so the window doesn't flash on
        // the wrong monitor before the native handle exists below.
        var bounds = screen.Bounds;
        Left = bounds.Left;
        Top = bounds.Top;
        Width = bounds.Width;
        Height = bounds.Height;

        // Authoritative placement: WPF's Left/Top/Width/Height are DPI-scaled logical
        // units, which only match the monitor's real pixel bounds when every monitor
        // shares the same scale factor. Operator and LED-panel monitors frequently don't
        // (e.g. 100% vs 125%), so the window ends up short of the edge on one side.
        // SetWindowPos operates in actual physical pixels regardless of DPI, so it's used
        // once the window has a real Win32 handle to guarantee an exact edge-to-edge fit.
        SourceInitialized += (_, _) => ApplyNativeBounds();
    }

    private void ApplyNativeBounds()
    {
        if (_targetScreen == null) return;
        var hwnd = new WindowInteropHelper(this).Handle;
        var b = _targetScreen.Bounds;
        NativeMethods.SetWindowPos(hwnd, IntPtr.Zero, b.Left, b.Top, b.Width, b.Height,
            NativeMethods.SWP_NOZORDER | NativeMethods.SWP_NOACTIVATE);
    }

    /// <summary>
    /// Toggles between letterboxed (whole frame visible, may leave bars if the asset's
    /// aspect ratio doesn't match the panel) and edge-to-edge (crops the overflow so the
    /// panel has zero empty area) rendering.
    ///
    /// Deliberately NOT implemented via MediaElement's own Stretch=UniformToFill: that
    /// mode has a long-documented WPF bug where its internal crop isn't reliably centered
    /// for video (the visible content ends up nudged toward one edge instead of centered).
    /// Stretch=Uniform, by contrast, is always centered correctly. So both elements stay
    /// on Uniform permanently, and "fill" is instead simulated with a manual, centered
    /// ScaleTransform computed from the asset's natural size vs the panel's — same visual
    /// result (edge-to-edge crop), without going through the buggy code path.
    /// </summary>
    public void SetFillMode(bool fill)
    {
        _fillMode = fill;
        ApplyZoom(ImageDisplay, GetPixelSize(ImageDisplay.Source));
        ApplyZoom(VideoDisplay, _videoNaturalSize);
    }

    private static Size? GetPixelSize(ImageSource? source) =>
        source is BitmapSource bmp ? new Size(bmp.PixelWidth, bmp.PixelHeight) : null;

    private void ApplyZoom(FrameworkElement element, Size? naturalSize)
    {
        if (!_fillMode || naturalSize is not { Width: > 0, Height: > 0 } natural ||
            ActualWidth <= 0 || ActualHeight <= 0)
        {
            element.RenderTransform = Transform.Identity;
            return;
        }

        // Uniform already scaled the content by min(cw/nw, ch/nh) and centered it — the
        // extra zoom needed to reach a full "cover" crop is just the ratio between that
        // and the max(...) a UniformToFill would have used, applied around the element's
        // own center so the already-centered Uniform result stays centered.
        var cw = ActualWidth;
        var ch = ActualHeight;
        var uniformScale = Math.Min(cw / natural.Width, ch / natural.Height);
        var fillScale = Math.Max(cw / natural.Width, ch / natural.Height);
        var extraZoom = fillScale / uniformScale;

        element.RenderTransformOrigin = new Point(0.5, 0.5);
        element.RenderTransform = new ScaleTransform(extraZoom, extraZoom);
    }

    /// <summary>Muted state of whatever is currently playing on the panel (video or audio asset).</summary>
    public bool IsMuted
    {
        get => _video.IsMuted;
        set => _video.IsMuted = value;
    }

    public void ShowIdle()
    {
        StopSlideshow();
        _video.Stop();
        VideoDisplay.Visibility = Visibility.Collapsed;
        ImageDisplay.Visibility = Visibility.Collapsed;
        LogoDisplay.Visibility = Visibility.Collapsed;
        IdleText.Visibility = Visibility.Visible;
    }

    /// <summary>Manual override: panel goes fully black (window background), no logo/text.</summary>
    public void ShowBlack()
    {
        StopSlideshow();
        _video.Stop();
        VideoDisplay.Visibility = Visibility.Collapsed;
        ImageDisplay.Visibility = Visibility.Collapsed;
        IdleText.Visibility = Visibility.Collapsed;
        LogoDisplay.Visibility = Visibility.Collapsed;
    }

    /// <summary>Manual override: shows the YouDO wordmark, e.g. between segments of a show.</summary>
    public void ShowLogo()
    {
        StopSlideshow();
        _video.Stop();
        VideoDisplay.Visibility = Visibility.Collapsed;
        ImageDisplay.Visibility = Visibility.Collapsed;
        IdleText.Visibility = Visibility.Collapsed;
        LogoDisplay.Visibility = Visibility.Visible;
    }

    public void ShowImage(string localFilePath)
    {
        StopSlideshow();
        ShowImageCore(localFilePath);
    }

    private void ShowImageCore(string localFilePath)
    {
        var bitmap = LoadBitmap(localFilePath);
        _video.Stop();
        VideoDisplay.Visibility = Visibility.Collapsed;
        IdleText.Visibility = Visibility.Collapsed;
        LogoDisplay.Visibility = Visibility.Collapsed;

        ImageDisplay.Source = bitmap;
        ImageDisplay.Visibility = Visibility.Visible;
        ApplyZoom(ImageDisplay, new Size(bitmap.PixelWidth, bitmap.PixelHeight));
    }

    public void PlayVideo(string localFilePath)
    {
        StopSlideshow();
        PlayVideoCore(localFilePath);
    }

    private void PlayVideoCore(string localFilePath)
    {
        ImageDisplay.Visibility = Visibility.Collapsed;
        IdleText.Visibility = Visibility.Collapsed;
        LogoDisplay.Visibility = Visibility.Collapsed;

        _videoNaturalSize = null;
        VideoDisplay.RenderTransform = Transform.Identity;
        VideoDisplay.Visibility = Visibility.Visible;
        _video.Play(localFilePath);
    }

    public void ShowAsset(MediaAssetDto asset, string localFilePath)
    {
        StopSlideshow();
        switch (asset.MediaType)
        {
            case "image":
                // A photo Windows can't decode (e.g. HEIC sent before the web started
                // converting it) must never take the app down mid-show.
                try { ShowImage(localFilePath); }
                catch
                {
                    ShowIdle();
                    PlaybackFailed?.Invoke(System.IO.Path.GetFileName(localFilePath));
                }
                break;
            case "video":
                PlayVideo(localFilePath);
                break;
            case "audio":
                // Audio-only content has nothing to show on the panel itself — keep the
                // idle slate and just play the sound (no video frames are produced).
                ShowIdle();
                _video.Play(localFilePath);
                break;
        }
    }
}
