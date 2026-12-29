$ErrorActionPreference = 'Stop'
$iconDir = Join-Path (Resolve-Path '.local').Path 'icon-build'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$svg = (Resolve-Path 'web\icon.svg').Path
New-Item -ItemType Directory -Force -Path $iconDir | Out-Null

$sourcePng = Join-Path $iconDir '256.png'
& $chrome '--headless=new' '--disable-gpu' '--hide-scrollbars' '--window-size=256,256' "--screenshot=$sourcePng" "file:///$($svg.Replace('\','/'))" | Out-Null

$source = @'
using System;
using System.Drawing;
using System.IO;

public static class IcoWriter
{
    static void U16(BinaryWriter writer, ushort value) { writer.Write(value); }
    static void U32(BinaryWriter writer, uint value) { writer.Write(value); }
    static void I32(BinaryWriter writer, int value) { writer.Write(value); }

    public static void Write(string output, string[] paths, int[] sizes)
    {
        var images = new byte[paths.Length][];
        for (var index = 0; index < paths.Length; index++)
        {
            using (var source = new Bitmap(paths[index]))
            {
            var width = sizes[index];
            var height = sizes[index];
            var maskStride = ((width + 31) / 32) * 4;
            using (var bitmap = new Bitmap(width, height))
            using (var graphics = Graphics.FromImage(bitmap))
            using (var image = new MemoryStream())
            using (var writer = new BinaryWriter(image))
            {
            graphics.DrawImage(source, 0, 0, width, height);
            U32(writer, 40);
            I32(writer, width);
            I32(writer, height * 2);
            U16(writer, 1);
            U16(writer, 32);
            U32(writer, 0);
            U32(writer, (uint)(width * height * 4 + maskStride * height));
            I32(writer, 0);
            I32(writer, 0);
            U32(writer, 0);
            U32(writer, 0);

            for (var y = height - 1; y >= 0; y--)
            for (var x = 0; x < width; x++)
            {
                var color = bitmap.GetPixel(x, y);
                writer.Write(color.B);
                writer.Write(color.G);
                writer.Write(color.R);
                writer.Write((byte)255);
            }
            writer.Write(new byte[maskStride * height]);
            images[index] = image.ToArray();
            }
            }
        }

        using (var outputStream = File.Create(output))
        using (var outputWriter = new BinaryWriter(outputStream))
        {
        U16(outputWriter, 0);
        U16(outputWriter, 1);
        U16(outputWriter, (ushort)images.Length);
        var offset = 6 + images.Length * 16;
        for (var index = 0; index < images.Length; index++)
        {
            var size = sizes[index] >= 256 ? 0 : sizes[index];
            outputWriter.Write((byte)size);
            outputWriter.Write((byte)size);
            outputWriter.Write((byte)0);
            outputWriter.Write((byte)0);
            U16(outputWriter, 1);
            U16(outputWriter, 32);
            U32(outputWriter, (uint)images[index].Length);
            U32(outputWriter, (uint)offset);
            offset += images[index].Length;
        }
        foreach (var image in images)
            outputWriter.Write(image);
        }
    }
}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Drawing
[IcoWriter]::Write(
    (Join-Path (Resolve-Path 'assets').Path 'share-my-window.ico'),
    (16, 32, 48, 256 | ForEach-Object { $sourcePng }),
    (16, 32, 48, 256)
)
Remove-Item -LiteralPath $iconDir -Recurse -Force
