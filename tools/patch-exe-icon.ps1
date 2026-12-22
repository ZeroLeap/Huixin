param(
  [Parameter(Mandatory = $true)][string]$ExePath,
  [Parameter(Mandatory = $true)][string]$IcoPath,
  [ValidatePattern('^(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){2,3}$')]
  [string]$Version = '0.6.0'
)
$ErrorActionPreference = 'Stop'

$exeFull = [IO.Path]::GetFullPath($ExePath)
$icoFull = [IO.Path]::GetFullPath($IcoPath)
if (-not (Test-Path -LiteralPath $exeFull -PathType Leaf)) { throw "EXE_NOT_FOUND: $exeFull" }
if (-not (Test-Path -LiteralPath $icoFull -PathType Leaf)) { throw "ICO_NOT_FOUND: $icoFull" }
$target = Get-Item -LiteralPath $exeFull -Force
if ($target.Name -ne 'Huixin.exe' -or $target.LinkType -or ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'HUIXIN_STAGED_COPY_REQUIRED'
}

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class PeIconPatcher {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr BeginUpdateResourceW(string pFileName, bool bDeleteExistingResources);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool UpdateResourceW(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool EndUpdateResourceW(IntPtr hUpdate, bool fDiscard);

  private const int RT_ICON = 3;
  private const int RT_GROUP_ICON = 14;
  private const int RT_VERSION = 16;
  private const ushort LANG_EN_US = 1033;

  // The pinned Electron build is unsigned. Reject signed input before writing
  // anything: a publisher must sign the final branded executable separately.
  private static void RequireUnsigned(string path) {
    using (var reader = new BinaryReader(File.OpenRead(path))) {
      if (reader.ReadUInt16() != 0x5A4D) throw new InvalidDataException("INVALID_DOS_HEADER");
      reader.BaseStream.Position = 0x3c;
      reader.BaseStream.Position = reader.ReadUInt32();
      if (reader.ReadUInt32() != 0x4550) throw new InvalidDataException("INVALID_PE_HEADER");
      reader.BaseStream.Position += 16;
      int size = reader.ReadUInt16();
      reader.ReadUInt16();
      long optional = reader.BaseStream.Position;
      int magic = reader.ReadUInt16();
      int directories = magic == 0x20b ? 112 : magic == 0x10b ? 96 : 0;
      if (directories == 0 || size < directories + 40) throw new InvalidDataException("INVALID_OPTIONAL_HEADER");
      reader.BaseStream.Position = optional + directories + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY
      if (reader.ReadUInt64() != 0) throw new InvalidDataException("HUIXIN_UNSIGNED_INPUT_REQUIRED");
    }
  }

  private static void Align(BinaryWriter writer) {
    while (writer.BaseStream.Position % 4 != 0) writer.Write((byte)0);
  }

  // VS_VERSIONINFO stores nested DWORD-aligned blocks. Text lengths count
  // UTF-16 code units including the terminator; binary lengths count bytes.
  private static byte[] Block(string key, bool text, byte[] value, params byte[][] children) {
    using (var stream = new MemoryStream())
    using (var writer = new BinaryWriter(stream)) {
      writer.Write((ushort)0);
      writer.Write(checked((ushort)(text ? value.Length / 2 : value.Length)));
      writer.Write((ushort)(text ? 1 : 0));
      writer.Write(Encoding.Unicode.GetBytes(key + "\0"));
      Align(writer);
      writer.Write(value);
      foreach (byte[] child in children) { Align(writer); writer.Write(child); }
      stream.Position = 0;
      writer.Write(checked((ushort)stream.Length));
      return stream.ToArray();
    }
  }

  private static byte[] Field(string key, string value) {
    return Block(key, true, Encoding.Unicode.GetBytes(value + "\0"));
  }

  // Keep this script ASCII so Windows PowerShell 5.1 reads it on every locale.
  private const string Product = "\u5f57\u5fc3";
  private const string Publisher = Product + "\uff08Huixin\uff09\u9879\u76ee\u8457\u4f5c\u6743\u4eba";
  private const string Copyright = "Copyright \u00a9 2026 " + Publisher;
  private static byte[] VersionResource(string version) {
    var v = new Version(version);
    if (v.Major > 65535 || v.Minor > 65535 || v.Build > 65535 || v.Revision > 65535)
      throw new InvalidDataException("HUIXIN_VERSION_OUT_OF_RANGE");
    uint high = ((uint)v.Major << 16) | (uint)v.Minor;
    uint low = ((uint)v.Build << 16) | (uint)Math.Max(0, v.Revision);
    uint[] fixedInfo = { 0xfeef04bd, 0x10000, high, low, high, low, 0x3f, 0, 0x40004, 1, 0, 0, 0 };
    var bytes = new byte[fixedInfo.Length * 4];
    Buffer.BlockCopy(fixedInfo, 0, bytes, 0, bytes.Length);
    byte[] empty = new byte[0];
    return Block("VS_VERSION_INFO", false, bytes,
      Block("StringFileInfo", true, empty, Block("040904B0", true, empty,
        Field("CompanyName", Publisher), Field("FileDescription", Product),
        Field("FileVersion", version), Field("InternalName", "Huixin"),
        Field("LegalCopyright", Copyright), Field("OriginalFilename", "Huixin.exe"),
        Field("ProductName", Product), Field("ProductVersion", version))),
      Block("VarFileInfo", true, empty, Block("Translation", false, new byte[] { 0x09, 0x04, 0xb0, 0x04 })));
  }

  public static int Patch(string exePath, string icoPath, string version) {
    RequireUnsigned(exePath);
    byte[] info = VersionResource(version);
    byte[] ico = File.ReadAllBytes(icoPath);
    if (ico.Length < 22) throw new InvalidDataException("ICO file too small");
    ushort reserved = BitConverter.ToUInt16(ico, 0);
    ushort type = BitConverter.ToUInt16(ico, 2);
    ushort count = BitConverter.ToUInt16(ico, 4);
    if (reserved != 0 || type != 1 || count < 1) throw new InvalidDataException("Invalid ICO header");
    if (ico.Length < 6 + count * 16) throw new InvalidDataException("Truncated ICO directory");

    byte[] group = new byte[6 + count * 14];
    Buffer.BlockCopy(ico, 0, group, 0, 6);

    IntPtr hUpdate = BeginUpdateResourceW(exePath, false);
    if (hUpdate == IntPtr.Zero) throw new Exception("BeginUpdateResourceW failed: " + Marshal.GetLastWin32Error());

    bool committed = false;
    try {
      for (int i = 0; i < count; i++) {
        int dirOff = 6 + i * 16;
        uint bytesInRes = BitConverter.ToUInt32(ico, dirOff + 8);
        uint imageOffset = BitConverter.ToUInt32(ico, dirOff + 12);
        if (bytesInRes == 0 || imageOffset < 6 + count * 16 || (long)imageOffset + bytesInRes > ico.Length)
          throw new InvalidDataException("Invalid ICO frame #" + i);

        byte[] frame = new byte[bytesInRes];
        Buffer.BlockCopy(ico, (int)imageOffset, frame, 0, (int)bytesInRes);

        ushort iconId = (ushort)(i + 1);
        if (!UpdateResourceW(hUpdate, new IntPtr(RT_ICON), new IntPtr(iconId), LANG_EN_US, frame, bytesInRes)) {
          throw new Exception("UpdateResourceW(RT_ICON #" + iconId + ") failed: " + Marshal.GetLastWin32Error());
        }

        int grpOff = 6 + i * 14;
        Buffer.BlockCopy(ico, dirOff, group, grpOff, 12);
        group[grpOff + 12] = (byte)(iconId & 0xFF);
        group[grpOff + 13] = (byte)((iconId >> 8) & 0xFF);
      }

      if (!UpdateResourceW(hUpdate, new IntPtr(RT_GROUP_ICON), new IntPtr(1), LANG_EN_US, group, (uint)group.Length)) {
        throw new Exception("UpdateResourceW(RT_GROUP_ICON #1) failed: " + Marshal.GetLastWin32Error());
      }

      if (!UpdateResourceW(hUpdate, new IntPtr(RT_VERSION), new IntPtr(1), LANG_EN_US, info, (uint)info.Length)) {
        throw new Exception("UpdateResourceW(RT_VERSION #1) failed: " + Marshal.GetLastWin32Error());
      }

      if (!EndUpdateResourceW(hUpdate, false)) {
        throw new Exception("EndUpdateResourceW failed: " + Marshal.GetLastWin32Error());
      }
      committed = true;
      RequireUnsigned(exePath);
      var actual = FileVersionInfo.GetVersionInfo(exePath);
      if (actual.FileDescription != Product || actual.ProductName != Product || actual.CompanyName != Publisher ||
          actual.OriginalFilename != "Huixin.exe" || actual.InternalName != "Huixin" || actual.LegalCopyright != Copyright ||
          actual.FileVersion != version || actual.ProductVersion != version)
        throw new InvalidDataException("HUIXIN_EXE_METADATA_MISMATCH");
      return count;
    } finally {
      if (!committed) EndUpdateResourceW(hUpdate, true);
    }
  }
}
'@

$frames = [PeIconPatcher]::Patch($exeFull, $icoFull, $Version)
Write-Output "PATCHED_ICON_FRAMES=$frames"
Write-Output "PATCHED_PRODUCT_VERSION=$Version"
