namespace LedController.Models;

// Mirrors the JSON shapes returned by apps/api/src/routes/devices.ts.
// Field names match the API's camelCase JSON exactly (see JsonSerializerOptions
// in ApiClient, which uses CamelCase naming policy).

public class PairResponse
{
    public bool Success { get; set; }
    public string DeviceAuth { get; set; } = "";
    public string VenueId { get; set; } = "";
    public string DeviceName { get; set; } = "";
}

public class SyncResponse
{
    public bool Success { get; set; }
    public string VenueId { get; set; } = "";
    public List<EventDto> Events { get; set; } = new();
}

public class EventDto
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string ClientName { get; set; } = "";
    public DateTime? StartAt { get; set; }
    public DateTime? TeardownAt { get; set; }
    public string Status { get; set; } = "";
    public List<MediaAssetDto> MediaAssets { get; set; } = new();
    public List<SpotifyPlaylistDto> SpotifyPlaylists { get; set; } = new();
}

// One of possibly several playlists curated for this event (see EventSpotifyPlaylist.tsx
// on the web side) — Comment is operator-facing context (e.g. "tocar no jantar"), shown
// alongside the name in ControlWindow so whoever's running the show picks the right one.
public class SpotifyPlaylistDto
{
    public string Id { get; set; } = "";
    public string SpotifyPlaylistId { get; set; } = "";
    public string SpotifyPlaylistName { get; set; } = "";
    public string? Comment { get; set; }

    public string DisplayComment => string.IsNullOrWhiteSpace(Comment) ? "Sem comentário" : Comment;
}

public class MediaAssetDto
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string MediaType { get; set; } = ""; // video | image | audio
    public string MimeType { get; set; } = "";
    public long SizeBytes { get; set; }
    public double? DurationSec { get; set; }
    public string Checksum { get; set; } = "";
    public int Order { get; set; }
    // Pasta enviada inteira na web (ex.: "Fotos da família"). Mídias com a mesma pasta viram
    // um único item na tela de controle, que toca em loop no painel (DisplayWindow.PlaySlideshow).
    public string? Folder { get; set; }
}

/// <summary>
/// One row of ControlWindow's media list: either a single asset, or a whole folder
/// (several assets played back-to-back in a loop).
/// </summary>
public class PlaylistEntry
{
    public string Name { get; init; } = "";
    public bool IsFolder { get; init; }
    public MediaAssetDto? Asset { get; init; }
    public List<MediaAssetDto> Assets { get; init; } = new();
    public string Subtitle { get; init; } = "";

    public static List<PlaylistEntry> Build(IEnumerable<MediaAssetDto> assets, Func<MediaAssetDto, bool> isCached)
    {
        var entries = new List<PlaylistEntry>();
        var folders = new Dictionary<string, List<MediaAssetDto>>();
        var folderSlots = new List<(int index, string name)>();
        foreach (var a in assets)
        {
            if (string.IsNullOrWhiteSpace(a.Folder))
            {
                entries.Add(new PlaylistEntry { Name = a.Name, Asset = a, Assets = { a }, Subtitle = AssetSubtitle(a, isCached(a)) });
                continue;
            }
            if (!folders.TryGetValue(a.Folder, out var list))
            {
                list = new List<MediaAssetDto>();
                folders[a.Folder] = list;
                folderSlots.Add((entries.Count, a.Folder));
                entries.Add(null!); // placeholder, filled below once the folder is complete
            }
            list.Add(a);
        }
        foreach (var (index, name) in folderSlots)
        {
            var list = folders[name];
            var photos = list.Count(x => x.MediaType == "image");
            var videos = list.Count(x => x.MediaType == "video");
            var cached = list.Count(isCached);
            var parts = new List<string>();
            if (photos > 0) parts.Add($"{photos} foto(s)");
            if (videos > 0) parts.Add($"{videos} vídeo(s)");
            var subtitle = $"📁 Apresentação em loop — {string.Join(", ", parts)}";
            if (cached < list.Count) subtitle += $" · ⏳ {cached}/{list.Count} no PC";
            entries[index] = new PlaylistEntry { Name = name, IsFolder = true, Assets = list, Subtitle = subtitle };
        }
        return entries;
    }

    private static string AssetSubtitle(MediaAssetDto a, bool cached)
    {
        var type = a.MediaType switch
        {
            "video" => "🎬 Vídeo — com áudio",
            "audio" => "🎵 Áudio",
            _ => "🖼 Imagem — sem áudio",
        };
        return cached ? type : type + " · ⏳ ainda não baixado";
    }
}

public class ApiErrorResponse
{
    public string? Error { get; set; }
}

public class DownloadUrlResponse
{
    public bool Success { get; set; }
    public string DownloadUrl { get; set; } = "";
    public string Checksum { get; set; } = "";
}

public class LatestVersionResponse
{
    public bool Success { get; set; }
    public string? Version { get; set; } // null when no release has been published yet
    public string? DownloadUrl { get; set; }
    public string? ReleaseNotes { get; set; }
    public DateTime? PublishedAt { get; set; }
}
