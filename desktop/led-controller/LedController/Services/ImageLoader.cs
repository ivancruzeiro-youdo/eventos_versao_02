using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace LedController.Services;

/// <summary>
/// Loads a photo for the panel/preview. Safe to call from a background thread (the result is
/// frozen), so a 10 MB camera JPEG never blocks the UI thread — which also paints the video
/// frames: decoding a big photo on it made a video playing on tela 2 stutter.
/// </summary>
public static class ImageLoader
{
    /// <param name="maxSide">Decodes straight to at most this size (much faster and lighter
    /// than decoding a 6000px photo only to show it on a 1080p panel).</param>
    public static BitmapSource Load(string path, int maxSide)
    {
        int w, h;
        ushort orientation = 1;
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            // Header only: size + EXIF orientation, no pixel decoding.
            var frame = BitmapDecoder.Create(fs, BitmapCreateOptions.DelayCreation | BitmapCreateOptions.IgnoreColorProfile,
                BitmapCacheOption.None).Frames[0];
            w = frame.PixelWidth;
            h = frame.PixelHeight;
            try
            {
                if (frame.Metadata is BitmapMetadata meta && meta.ContainsQuery("System.Photo.Orientation") &&
                    meta.GetQuery("System.Photo.Orientation") is ushort o)
                    orientation = o;
            }
            catch { /* formats without EXIF (PNG/GIF/BMP) */ }
        }

        var bmp = new BitmapImage();
        bmp.BeginInit();
        bmp.CacheOption = BitmapCacheOption.OnLoad; // reads the file fully and releases it
        bmp.CreateOptions = BitmapCreateOptions.IgnoreColorProfile;
        bmp.UriSource = new Uri(path, UriKind.Absolute);
        if (Math.Max(w, h) > maxSide)
        {
            if (w >= h) bmp.DecodePixelWidth = maxSide; else bmp.DecodePixelHeight = maxSide;
        }
        bmp.EndInit();
        bmp.Freeze();

        // Phones save photos "sideways" plus an EXIF flag saying how to rotate them; WPF ignores
        // the flag, so portrait photos showed up lying down. 3 = 180°, 6 = 90° cw, 8 = 270° cw.
        BitmapSource result = orientation switch
        {
            3 => new TransformedBitmap(bmp, new RotateTransform(180)),
            6 => new TransformedBitmap(bmp, new RotateTransform(90)),
            8 => new TransformedBitmap(bmp, new RotateTransform(270)),
            _ => bmp,
        };
        if (!result.IsFrozen) result.Freeze();
        return result;
    }
}
