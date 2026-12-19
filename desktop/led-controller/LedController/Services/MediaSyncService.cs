using System.IO;
using System.Text.Json;
using LedController.Models;
using Timer = System.Threading.Timer;

namespace LedController.Services;

/// <summary>
/// Periodically pulls GET /devices/sync and keeps the local media cache up to date.
/// Playback (see ControlWindow/DisplayWindow) only ever reads from the local cache,
/// never the network — this is what makes the show run offline once synced.
///
/// Every upcoming (confirmed / in progress) event of this venue is downloaded, not only the
/// one selected on screen, nearest event first — so by the time a show starts its media is
/// already on disk even if the internet drops during the event.
/// </summary>
public class MediaSyncService : IDisposable
{
    private readonly ApiClient _api;
    private readonly string _deviceAuth;
    private readonly Timer _timer;
    private readonly object _manifestLock = new();
    // A big video can take longer than the 2-minute tick: without this gate a second sync
    // would start downloading the same file into the same path at the same time.
    private readonly SemaphoreSlim _syncGate = new(1, 1);
    private Dictionary<string, string> _manifest; // assetId -> checksum fully downloaded

    public event Action<SyncResponse>? Synced;
    public event Action<Exception>? SyncFailed;
    /// <summary>Human-readable download progress ("Baixando 3 de 12: foto.jpg"), or null when idle.</summary>
    public event Action<string?>? Progress;

    public MediaSyncService(ApiClient api, string deviceAuth, TimeSpan interval)
    {
        _api = api;
        _deviceAuth = deviceAuth;
        _manifest = LoadManifest();
        _interval = interval;
        // Not started here: the first sync can answer in under a second (everything cached),
        // and its Synced event would fire before the control window subscribed — leaving the
        // event list empty until the next sync. App calls Start() once the windows exist.
        _timer = new Timer(async _ => await SafeSyncOnce(), null, Timeout.InfiniteTimeSpan, interval);
    }

    private readonly TimeSpan _interval;

    /// <summary>Last successful sync response (null until the first one) — lets a window that
    /// subscribes late still show the current list.</summary>
    public SyncResponse? LastResult { get; private set; }

    public void Start() => _timer.Change(TimeSpan.Zero, _interval);

    public async Task SafeSyncOnce()
    {
        if (!await _syncGate.WaitAsync(0)) return; // a sync is already running
        try
        {
            var result = await _api.SyncAsync(_deviceAuth);
            LastResult = result;
            // Show the event list right away (with "not downloaded yet" markers), then again
            // once downloads finish, so the operator isn't staring at an empty screen while a
            // large video downloads.
            Synced?.Invoke(result);
            await ReconcileAsync(result);
            await _api.HeartbeatAsync(_deviceAuth);
            Synced?.Invoke(result);
        }
        catch (Exception ex)
        {
            // Offline-first: a failed sync is not fatal — whatever was already
            // downloaded on a previous successful sync keeps working.
            SyncFailed?.Invoke(ex);
        }
        finally
        {
            Progress?.Invoke(null);
            _syncGate.Release();
        }
    }

    private async Task ReconcileAsync(SyncResponse result)
    {
        var neededIds = new HashSet<string>();
        var toDownload = new List<MediaAssetDto>();
        foreach (var ev in result.Events.OrderBy(e => e.StartAt ?? DateTime.MaxValue))
        {
            foreach (var asset in ev.MediaAssets)
            {
                if (!neededIds.Add(asset.Id)) continue;
                if (!IsCached(asset)) toDownload.Add(asset);
            }
        }

        for (var i = 0; i < toDownload.Count; i++)
        {
            var asset = toDownload[i];
            Progress?.Invoke($"Baixando {i + 1} de {toDownload.Count}: {asset.Name}");
            var destPath = GetCachedPath(asset);
            var partPath = destPath + ".part";
            try
            {
                var download = await _api.GetMediaDownloadUrlAsync(_deviceAuth, asset.Id);
                // Download to a temporary file and only move it into place when complete: a
                // connection drop mid-download must never leave a truncated file under the
                // final name (it would be treated as playable and show a broken/black panel).
                await _api.DownloadToFileAsync(download.DownloadUrl, partPath);
                File.Move(partPath, destPath, overwrite: true);
                lock (_manifestLock) _manifest[asset.Id] = asset.Checksum;
                SaveManifest();
            }
            catch
            {
                // Left out of the manifest — retried on the next sync tick. (Also covers the
                // file being in use because it's playing right now on the panel.)
                TryDelete(partPath);
            }
        }

        // Clean up cached files for assets no longer referenced by any upcoming event.
        // Match by id prefix since the cached filename carries a mime-derived extension.
        List<string> stale;
        lock (_manifestLock) stale = _manifest.Keys.Except(neededIds).ToList();
        foreach (var staleId in stale)
        {
            var allGone = true;
            foreach (var file in Directory.GetFiles(DeviceConfigStore.MediaCacheDir, staleId + ".*"))
                allGone &= TryDelete(file); // may be locked if it's on screen — retried next tick
            if (allGone) lock (_manifestLock) _manifest.Remove(staleId);
        }

        SaveManifest();
    }

    // MediaElement (Media Foundation) picks its decoder from the local file's extension,
    // not by sniffing content — a cached file saved without one silently fails to play
    // (shows as a black/blank panel with no error), so the cache filename must carry it.
    public string GetCachedPath(MediaAssetDto asset) =>
        Path.Combine(DeviceConfigStore.MediaCacheDir, asset.Id + ExtensionForMimeType(asset.MimeType));

    /// <summary>True only for a complete download of the asset's current version.</summary>
    public bool IsCached(MediaAssetDto asset)
    {
        lock (_manifestLock)
        {
            if (!_manifest.TryGetValue(asset.Id, out var checksum) || checksum != asset.Checksum) return false;
        }
        return File.Exists(GetCachedPath(asset));
    }

    private static bool TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string ExtensionForMimeType(string mimeType) => mimeType switch
    {
        "video/mp4" => ".mp4",
        "video/webm" => ".webm",
        "video/quicktime" => ".mov",
        "video/x-matroska" => ".mkv",
        "video/x-msvideo" => ".avi",
        "video/x-m4v" => ".m4v",
        "video/3gpp" => ".3gp",
        "video/mpeg" => ".mpg",
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/bmp" => ".bmp",
        "audio/mpeg" => ".mp3",
        "audio/wav" => ".wav",
        _ => "",
    };

    private static Dictionary<string, string> LoadManifest()
    {
        try
        {
            if (!File.Exists(DeviceConfigStore.ManifestPath)) return new();
            var json = File.ReadAllText(DeviceConfigStore.ManifestPath);
            return JsonSerializer.Deserialize<Dictionary<string, string>>(json) ?? new();
        }
        catch
        {
            return new();
        }
    }

    private void SaveManifest()
    {
        string json;
        lock (_manifestLock) json = JsonSerializer.Serialize(_manifest);
        var tmp = DeviceConfigStore.ManifestPath + ".tmp";
        File.WriteAllText(tmp, json);
        File.Move(tmp, DeviceConfigStore.ManifestPath, overwrite: true);
    }

    public void Dispose()
    {
        _timer.Dispose();
        _syncGate.Dispose();
    }
}
