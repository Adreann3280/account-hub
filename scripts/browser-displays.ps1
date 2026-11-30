$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class AccountHubDisplays {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct Device {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
        public int Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Key;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool EnumDisplayDevices(string name, uint index, ref Device device, uint flags);
}
'@
$adapters = @{}
for ($index = 0; ; $index++) {
    $device = New-Object AccountHubDisplays+Device
    $device.cb = [Runtime.InteropServices.Marshal]::SizeOf($device)
    if (-not [AccountHubDisplays]::EnumDisplayDevices([NullString]::Value, $index, [ref]$device, 0)) { break }
    $adapters[$device.Name] = $device
}
$displays = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
    $adapter = $adapters[$_.DeviceName]
    [PSCustomObject]@{
        deviceName = $_.DeviceName
        adapter = $adapter.Description
        primary = $_.Primary
        virtual = ($adapter.Description -match 'Virtual Display Driver|MttVDD|IddSampleDriver')
        bounds = @{ left = $_.Bounds.X; top = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height }
        workArea = @{ left = $_.WorkingArea.X; top = $_.WorkingArea.Y; width = $_.WorkingArea.Width; height = $_.WorkingArea.Height }
    }
})
ConvertTo-Json -InputObject $displays -Depth 4 -Compress
