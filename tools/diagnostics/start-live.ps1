param(
    [string]$TunnelUrl,
    [switch]$PromptForAdmin
)

$previousTunnel = $env:ENOISE_DIAG_TUNNEL
try {
    if ($TunnelUrl) {
        $env:ENOISE_DIAG_TUNNEL = $TunnelUrl
    }
    if ($PromptForAdmin) {
        $adminSession = Read-Host 'E-Noise admin session token' -AsSecureString
        $env:ENOISE_DIAG_TOKEN = [System.Net.NetworkCredential]::new('', $adminSession).Password
    }
    & node (Join-Path $PSScriptRoot 'live-monitor.mjs')
} finally {
    if ($PromptForAdmin) {
        Remove-Item Env:ENOISE_DIAG_TOKEN -ErrorAction SilentlyContinue
        if ($adminSession) { $adminSession.Dispose() }
    }
    $env:ENOISE_DIAG_TUNNEL = $previousTunnel
}
