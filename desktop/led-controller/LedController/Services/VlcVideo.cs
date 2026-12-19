using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using LibVLCSharp.Shared;
using Image = System.Windows.Controls.Image;
using MediaPlayer = LibVLCSharp.Shared.MediaPlayer;
using Size = System.Windows.Size;

namespace LedController.Services;

/// <summary>
/// Plays a local video/audio file with LibVLC and paints each decoded frame into a plain WPF
/// <see cref="Image"/> (via a WriteableBitmap).
///
/// Why not WPF's MediaElement: it decodes through the codecs installed on each Windows PC, so
/// an HEVC/H.265 video (default on iPhones and recent cameras) — or a MOV/MKV etc. — silently
/// plays as a black screen on a PC without the right extension. LibVLC ships its own decoders,
/// so whatever an operator uploads plays the same on every venue PC.
///
/// Why render into an Image instead of LibVLC's VideoView: VideoView is a native child window
/// (WPF "airspace"), which can't be scaled/cropped by RenderTransform (used for "preencher
/// tela") nor layered with the logo/idle slates. A WriteableBitmap is just another WPF image.
/// </summary>
public sealed class VlcVideo : IDisposable
{
    private static LibVLC? _libVlc;
    private static readonly object InitLock = new();

    private readonly Image _target;
    private readonly Dispatcher _dispatcher;
    private readonly MediaPlayer _player;
    private readonly int _maxWidth;
    private readonly int _maxHeight;
    private readonly bool _audio;

    // Frame buffer written by VLC's video thread, copied into the bitmap on the UI thread.
    private readonly object _bufferLock = new();
    private IntPtr _buffer = IntPtr.Zero;
    private int _width, _height, _pitch;
    private int _renderQueued;
    private WriteableBitmap? _bitmap;

    private Media? _media;
    private string? _path;
    private bool _muted;
    private long _audioDelayUs;
    private double? _pendingSeek; // seek requested after the file ended — applied once it plays again

    /// <summary>Video (or audio) started playing.</summary>
    public event Action? Opened;
    /// <summary>Reached the end of the file.</summary>
    public event Action? Ended;
    /// <summary>The file couldn't be opened/decoded.</summary>
    public event Action? Failed;
    /// <summary>Frame size became known/changed (NaturalSize updated).</summary>
    public event Action? SizeChanged;

    /// <summary>Pixel size of the frames being rendered (keeps the video's aspect ratio).</summary>
    public Size? NaturalSize { get; private set; }

    public string? CurrentPath => _path;

    /// <summary>A file is loaded (playing, paused or finished) — until Stop().</summary>
    public bool HasMedia => _path != null && _media != null;
    public long LengthMs => HasMedia ? _player.Length : 0;
    public long TimeMs => HasMedia ? _player.Time : 0;
    public bool HasEnded => _player.State == VLCState.Ended;

    /// <summary>Jumps to a point of the file (0..1). Works also after it reached the end.</summary>
    public void SeekTo(double fraction)
    {
        if (_media == null) return;
        fraction = Math.Clamp(fraction, 0, 0.995);
        if (_player.State is VLCState.Ended or VLCState.Stopped or VLCState.Error)
        {
            _pendingSeek = fraction;
            _player.Stop();
            _player.Play(_media);
            return;
        }
        _player.Position = (float)fraction;
    }

    /// <summary>Holds the sound back by this much so it lines up with the (late) picture.</summary>
    public int AudioDelayMs
    {
        get => (int)(_audioDelayUs / 1000);
        set { _audioDelayUs = value * 1000L; if (_player.IsPlaying) _player.SetAudioDelay(_audioDelayUs); }
    }

    /// <param name="maxWidth">Frames are scaled down by VLC to fit this box — no point copying
    /// a 4K frame per tick into a panel/preview that's much smaller.</param>
    /// <param name="audio">false = the file is opened with no audio track at all (operator
    /// preview): guaranteed silence, unlike Mute, which VLC only applies once the audio output
    /// exists — so a muted preview could still leak sound for a moment while opening.</param>
    public VlcVideo(Image target, int maxWidth = 1920, int maxHeight = 1080, bool audio = true)
    {
        _audio = audio;
        _target = target;
        _dispatcher = target.Dispatcher;
        _maxWidth = maxWidth;
        _maxHeight = maxHeight;

        _player = new MediaPlayer(Lib);
        _player.SetVideoFormatCallbacks(OnVideoFormat, OnVideoCleanup);
        _player.SetVideoCallbacks(OnLock, OnUnlock, OnDisplay);

        // VLC raises these on its own threads; never call back into VLC from there.
        _player.Playing += (_, _) => _dispatcher.BeginInvoke(() =>
        {
            _player.Mute = _muted;
            if (_audioDelayUs != 0) _player.SetAudioDelay(_audioDelayUs);
            if (_pendingSeek is double f) { _pendingSeek = null; _player.Position = (float)f; }
            Opened?.Invoke();
        });
        // Re-apply mute as soon as the audio stream appears (before Playing fires), so a panel
        // that's muted doesn't blip sound at the start of a video.
        _player.ESAdded += (_, e) => { if (e.Type == TrackType.Audio && _muted) _player.Mute = true; };
        _player.EndReached += (_, _) => _dispatcher.BeginInvoke(() => Ended?.Invoke());
        _player.EncounteredError += (_, _) => _dispatcher.BeginInvoke(() => Failed?.Invoke());
    }

    public static LibVLC Lib
    {
        get
        {
            lock (InitLock)
            {
                if (_libVlc != null) return _libVlc;
                // Single-file publish extracts the bundled libvlc folder next to the app's
                // assemblies; AppContext.BaseDirectory points there (and to bin\ in dev).
                var dir = Path.Combine(AppContext.BaseDirectory, "libvlc", "win-x64");
                if (Directory.Exists(dir)) Core.Initialize(dir); else Core.Initialize();
                _libVlc = new LibVLC("--no-osd", "--no-video-title-show", "--no-snapshot-preview", "--quiet");
                return _libVlc;
            }
        }
    }

    public bool IsMuted
    {
        get => _muted;
        set { _muted = value; _player.Mute = value; }
    }

    public void Play(string path)
    {
        StopCore();
        _path = path;
        _pendingSeek = null;
        NaturalSize = null;
        _media = new Media(Lib, new Uri(path, UriKind.Absolute));
        if (!_audio) _media.AddOption(":no-audio");
        _player.Play(_media);
        if (_muted) _player.Mute = true;
    }

    /// <summary>Starts the current file over (used for loops).</summary>
    public void Restart()
    {
        if (_media == null) return;
        _player.Stop();
        _player.Play(_media);
    }

    public void Stop()
    {
        StopCore();
        _path = null;
        _target.Source = null;
    }

    private void StopCore()
    {
        if (_player.IsPlaying || _player.State is VLCState.Paused or VLCState.Opening or VLCState.Buffering or VLCState.Ended or VLCState.Error)
            _player.Stop();
        _media?.Dispose();
        _media = null;
    }

    // ---- VLC video callbacks (VLC's video thread) ----

    private uint OnVideoFormat(ref IntPtr opaque, IntPtr chroma, ref uint width, ref uint height, ref uint pitches, ref uint lines)
    {
        // BGRA 32-bit, matches WPF's Bgr32.
        Marshal.Copy(new[] { (byte)'R', (byte)'V', (byte)'3', (byte)'2' }, 0, chroma, 4);

        double w = width, h = height;
        var scale = Math.Min(1.0, Math.Min(_maxWidth / w, _maxHeight / h));
        var outW = Math.Max(2, (int)(w * scale) & ~1);
        var outH = Math.Max(2, (int)(h * scale) & ~1);
        width = (uint)outW;
        height = (uint)outH;
        pitches = (uint)(outW * 4);
        lines = (uint)outH;

        lock (_bufferLock)
        {
            if (_buffer != IntPtr.Zero) Marshal.FreeHGlobal(_buffer);
            _width = outW;
            _height = outH;
            _pitch = outW * 4;
            _buffer = Marshal.AllocHGlobal(_pitch * _height);
        }
        _dispatcher.BeginInvoke(() =>
        {
            NaturalSize = new Size(outW, outH);
            SizeChanged?.Invoke();
        });
        return 1;
    }

    private void OnVideoCleanup(ref IntPtr opaque) => FreeBuffer();

    private void FreeBuffer()
    {
        lock (_bufferLock)
        {
            if (_buffer != IntPtr.Zero) Marshal.FreeHGlobal(_buffer);
            _buffer = IntPtr.Zero;
            _width = _height = _pitch = 0;
        }
    }

    // Lock/Unlock bracket VLC writing a frame into the buffer, so the UI never copies a
    // half-written frame (Monitor is re-entrant per thread; VLC calls both on its video thread).
    private IntPtr OnLock(IntPtr opaque, IntPtr planes)
    {
        Monitor.Enter(_bufferLock);
        Marshal.WriteIntPtr(planes, _buffer);
        return IntPtr.Zero;
    }

    private void OnUnlock(IntPtr opaque, IntPtr picture, IntPtr planes) => Monitor.Exit(_bufferLock);

    private void OnDisplay(IntPtr opaque, IntPtr picture)
    {
        // Coalesce: if the UI hasn't drawn the previous frame yet, don't queue another.
        if (Interlocked.Exchange(ref _renderQueued, 1) == 0)
            _dispatcher.BeginInvoke(RenderFrame, DispatcherPriority.Render);
    }

    // ---- UI thread ----

    private void RenderFrame()
    {
        Interlocked.Exchange(ref _renderQueued, 0);
        if (_path == null) return;
        lock (_bufferLock)
        {
            if (_buffer == IntPtr.Zero || _width == 0) return;
            if (_bitmap == null || _bitmap.PixelWidth != _width || _bitmap.PixelHeight != _height)
            {
                _bitmap = new WriteableBitmap(_width, _height, 96, 96, PixelFormats.Bgr32, null);
            }
            _bitmap.WritePixels(new Int32Rect(0, 0, _width, _height), _buffer, _pitch * _height, _pitch);
        }
        if (!ReferenceEquals(_target.Source, _bitmap)) _target.Source = _bitmap;
    }

    public void Dispose()
    {
        StopCore();
        _player.Dispose();
        FreeBuffer();
    }
}
