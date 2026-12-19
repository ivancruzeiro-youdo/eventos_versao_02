using System.IO;
using System.Text.Json;

namespace LedController.Services;

/// <summary>
/// Per-PC playback settings, kept next to the device config (survives app updates).
/// </summary>
public sealed class PlayerSettings
{
    /// <summary>
    /// How much the panel's sound is held back so it lines up with the picture. The picture
    /// always arrives a bit late: the app paints each video frame through the WPF compositor
    /// (~1–2 frames), and LED processors/sender cards add their own 1–2 frames — which varies
    /// per venue, so the operator can tune it. 40 ms covers the app's own part.
    /// </summary>
    public int AudioDelayMs { get; set; } = 40;

    private static string FilePath => Path.Combine(DeviceConfigStore.AppDataDir, "player-settings.json");

    public static PlayerSettings Load()
    {
        try
        {
            if (File.Exists(FilePath))
                return JsonSerializer.Deserialize<PlayerSettings>(File.ReadAllText(FilePath)) ?? new();
        }
        catch { /* corrupt file → defaults */ }
        return new();
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(DeviceConfigStore.AppDataDir);
            File.WriteAllText(FilePath, JsonSerializer.Serialize(this));
        }
        catch { /* not critical */ }
    }
}
