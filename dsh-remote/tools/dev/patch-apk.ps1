# Swap the Hermes bundle inside a release APK and re-sign it (Windows PowerShell 5.1 compatible).
<#
.SYNOPSIS
  Swap the JS bundle inside an already-built DSH Remote APK and re-sign it.

.DESCRIPTION
  The app's native dependencies do not change for JS-only features (a question
  card, URL handling, copy tweaks), so a full Gradle build is unnecessary and
  needs an Android SDK this machine does not have. The release APK carries the
  Hermes bundle at `assets/index.android.bundle`; `expo export --platform android`
  produces an equivalent `.hbc` that can be dropped in, after which the archive
  must be re-signed because the ZIP changed.

  Signing uses uber-apk-signer's built-in debug keystore, which is what the
  upstream release does as well. A different certificate than the author's means
  an already-installed build must be uninstalled first.

.PARAMETER BaseApk
  Original release APK to patch.

.PARAMETER Bundle
  Hermes bytecode produced by `expo export --platform android`.

.PARAMETER OutApk
  Destination path for the signed APK.

.PARAMETER Version
  Optional display version (e.g. 0.3.1). A JS-only patch cannot change the
  native versionName/versionCode in AndroidManifest, but the app reads its
  version from the embedded Expo config (assets/app.config), so rewriting that
  makes the installed build identifiable.

.EXAMPLE
  powershell -File tools/dev/patch-apk.ps1 -BaseApk D:\dsh-remote-0.1.24-release.apk `
    -Bundle app\dist-export\_expo\static\js\android\entry-*.hbc -OutApk dist\dsh-remote-patched.apk -Version 0.3.10

.PARAMETER ManifestVersion
  Optional new versionName written into the binary AndroidManifest (this is what
  Android's own "App info" screen shows). AXML stores it as UTF-16 with a length
  prefix, so the replacement MUST be the same character count as the original
  (0.1.24 -> 0.3.10). Nothing else in the archive shifts.

.PARAMETER KeepAbis
  Optional comma list of native ABIs to keep, e.g. "arm64-v8a". Every lib/<abi>/
  entry outside the list is removed before signing. The upstream APK ships
  arm64-v8a + x86_64; x86_64 exists only for emulators and is half the file
  (67 MB of 143 MB), so a phone build has no use for it.

.PARAMETER ManifestVersionCode
  Optional new android:versionCode written into the binary AndroidManifest (an
  AXML integer attribute, same width, so the file layout is unchanged). Without
  it every build keeps the base's versionCode (24 from the 0.1.24 shell), so
  Android treats a new release as "same version reinstall" - some ROMs refuse
  that, and installing an older/other build with a higher code would be blocked
  as a downgrade. Must be greater than the current value.
#>
param(
  [Parameter(Mandatory = $true)][string]$BaseApk,
  [Parameter(Mandatory = $true)][string]$Bundle,
  [Parameter(Mandatory = $true)][string]$OutApk,
  [string]$Version,
  [string]$ManifestVersion,
  [string]$ManifestVersionFrom = '0.1.24',
  [string]$ManifestVersionCode,
  # Optional explicit versionCode for assets/app.config. By default the script
  # increments the base config's value by one; pass this when the manifest
  # versionCode was raised by more (e.g. rebuilding from a fixed base APK).
  [string]$ConfigVersionCode,
  [string]$KeepAbis,
  [string]$IconDir
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$base = (Resolve-Path $BaseApk).Path
$hbc = (Resolve-Path $Bundle).Path
$outFull = [System.IO.Path]::GetFullPath($OutApk)
$outDir = Split-Path -Parent $outFull
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$work = Join-Path (Split-Path -Parent $outFull) ('.patch-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$unsigned = Join-Path $work 'unsigned.apk'
Copy-Item $base $unsigned -Force

Write-Host "base   : $base"
Write-Host "bundle : $hbc ($([math]::Round((Get-Item $hbc).Length / 1MB, 2)) MB)"

# Replace the bundle entry. Keep it STORED so the runtime can mmap it.
$zip = [System.IO.Compression.ZipFile]::Open($unsigned, [System.IO.Compression.ZipArchiveMode]::Update)
try {
  $entry = $zip.GetEntry('assets/index.android.bundle')
  if ($null -eq $entry) { throw "assets/index.android.bundle not found in $base" }
  $entry.Delete()
  $created = $zip.CreateEntry('assets/index.android.bundle', [System.IO.Compression.CompressionLevel]::NoCompression)
  $target = $created.Open()
  try {
    $source = [System.IO.File]::OpenRead($hbc)
    try { $source.CopyTo($target) } finally { $source.Dispose() }
  } finally { $target.Dispose() }

  # The installed version shown in the app comes from the embedded Expo config,
  # not from the (unpatched) native manifest. Rewrite it so a rebuilt APK is
  # identifiable on the phone.
  if (-not [string]::IsNullOrWhiteSpace($Version)) {
    $configEntry = $zip.GetEntry('assets/app.config')
    if ($null -eq $configEntry) { throw 'assets/app.config not found in the base APK' }
    $reader = New-Object System.IO.StreamReader($configEntry.Open(), [System.Text.Encoding]::UTF8)
    $configText = $reader.ReadToEnd()
    $reader.Dispose()
    $config = $configText | ConvertFrom-Json
    $config.version = $Version
    if ($null -ne $config.android) {
      if (-not [string]::IsNullOrWhiteSpace($ConfigVersionCode)) {
        $config.android.versionCode = [int]$ConfigVersionCode
      } else {
        $code = 0
        if ($config.android.versionCode -is [int]) { $code = [int]$config.android.versionCode }
        $config.android.versionCode = $code + 1
      }
    }
    $configEntry.Delete()
    $newEntry = $zip.CreateEntry('assets/app.config', [System.IO.Compression.CompressionLevel]::Optimal)
    $writer = New-Object System.IO.StreamWriter($newEntry.Open(), (New-Object System.Text.UTF8Encoding($false)))
    try { $writer.Write(($config | ConvertTo-Json -Depth 20 -Compress)) } finally { $writer.Dispose() }
    Write-Host "version: $Version (config versionCode -> $($config.android.versionCode))"
  }

  # Android's own "App info" screen reads versionName from the binary manifest,
  # which is UTF-16 with a length prefix - so only a same-length string can be
  # swapped in place without breaking AXML offsets.
  #
  # versionCode is a plain INT attribute (same 4 bytes), so it can be rewritten
  # in place too. It matters for updates: the shell inherited versionCode 24, so
  # every release used to look like "same version reinstall" to Android.
  if ((-not [string]::IsNullOrWhiteSpace($ManifestVersion)) -or (-not [string]::IsNullOrWhiteSpace($ManifestVersionCode))) {
    $manifestEntry = $zip.GetEntry('AndroidManifest.xml')
    if ($null -eq $manifestEntry) { throw 'AndroidManifest.xml not found in the base APK' }
    $stream = $manifestEntry.Open()
    $buffer = New-Object System.IO.MemoryStream
    $stream.CopyTo($buffer); $stream.Dispose()
    $xmlBytes = $buffer.ToArray()

    if (-not [string]::IsNullOrWhiteSpace($ManifestVersion)) {
      if ($ManifestVersion.Length -ne $ManifestVersionFrom.Length) {
        throw "ManifestVersion '$ManifestVersion' must be exactly $($ManifestVersionFrom.Length) characters (same as '$ManifestVersionFrom')"
      }
      $from = [System.Text.Encoding]::Unicode.GetBytes($ManifestVersionFrom)
      $to = [System.Text.Encoding]::Unicode.GetBytes($ManifestVersion)
      $hits = 0
      for ($i = 0; $i -le $xmlBytes.Length - $from.Length; $i++) {
        $match = $true
        for ($j = 0; $j -lt $from.Length; $j++) { if ($xmlBytes[$i + $j] -ne $from[$j]) { $match = $false; break } }
        if ($match) {
          for ($j = 0; $j -lt $to.Length; $j++) { $xmlBytes[$i + $j] = $to[$j] }
          $hits += 1
          $i += $from.Length - 1
        }
      }
      if ($hits -ne 1) { throw "expected exactly one UTF-16 '$ManifestVersionFrom' in AndroidManifest.xml, found $hits" }
      Write-Host "manifest versionName: $ManifestVersionFrom -> $ManifestVersion"
    }

    if (-not [string]::IsNullOrWhiteSpace($ManifestVersionCode)) {
      # Keep this block ASCII-only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI,
      # so non-ASCII comments here decode into garbage that can swallow the next
      # line (that is how a mangled comment ate "$inXml = ..." once).
      # AXML is binary (string pool + attribute records): the byte work lives in
      # the node helper, this script only writes the patched bytes back.
      $inXml = Join-Path $work 'manifest-in.xml'
      $outXml = Join-Path $work 'manifest-out.xml'
      [System.IO.File]::WriteAllBytes($inXml, $xmlBytes)
      $nodeExe = (Get-Command node -ErrorAction Stop).Source
      $bump = Join-Path $PSScriptRoot 'bump-axml-version-code.mjs'
      & $nodeExe $bump $inXml $outXml $ManifestVersionCode | ForEach-Object { Write-Host "manifest $_" }
      if ($LASTEXITCODE -ne 0) { throw "bump-axml-version-code failed (exit $LASTEXITCODE)" }
      $xmlBytes = [System.IO.File]::ReadAllBytes($outXml)
    }

    $manifestEntry.Delete()
    $newManifest = $zip.CreateEntry('AndroidManifest.xml', [System.IO.Compression.CompressionLevel]::Optimal)
    $out = $newManifest.Open()
    try { $out.Write($xmlBytes, 0, $xmlBytes.Length) } finally { $out.Dispose() }
  }

  # Optional: drop native ABIs the target device cannot use. lib/ entries are
  # STORED (extractNativeLibs=false), so their length is the whole saving.
  if (-not [string]::IsNullOrWhiteSpace($KeepAbis)) {
    $keep = @($KeepAbis.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    $drop = @()
    $bytes = 0
    foreach ($entry in $zip.Entries) {
      if ($entry.FullName -notmatch '^lib/([^/]+)/') { continue }
      if ($keep -contains $matches[1]) { continue }
      $drop += $entry
      $bytes += $entry.Length
    }
    foreach ($entry in $drop) { $entry.Delete() }
    if ($drop.Count -gt 0) {
      Write-Host ("pruned {0} native entries ({1:N0} bytes), kept: {2}" -f $drop.Count, $bytes, ($keep -join ','))
    } else {
      Write-Host ("no native entries to prune, kept: {0}" -f ($keep -join ','))
    }
  }

  # Optional: replace resource images (launcher icons, splash logo) whose entry
  # names are obfuscated. Each file in -IconDir is named exactly like the entry
  # it replaces, e.g. "sK.webp" or "42.png".
  if ($IconDir) {
    $iconRoot = (Resolve-Path $IconDir).Path
    $replaced = 0
    Get-ChildItem $iconRoot -File | ForEach-Object {
      $entryName = 'res/' + $_.Name
      $existing = $zip.GetEntry($entryName)
      if ($null -eq $existing) { Write-Host ("skip: no entry " + $entryName); return }
      # Update mode appends: without the delete the archive ends up with two
      # entries of the same name and apksig refuses to sign it.
      $existing.Delete()
      $imageBytes = [System.IO.File]::ReadAllBytes($_.FullName)
      $outEntry = $zip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::NoCompression)
      $outStream = $outEntry.Open()
      try { $outStream.Write($imageBytes, 0, $imageBytes.Length) } finally { $outStream.Dispose() }
      $replaced += 1
    }
    Write-Host ("replaced {0} resource image(s) from {1}" -f $replaced, $iconRoot)
  }
} finally { $zip.Dispose() }

$signer = Join-Path $PSScriptRoot '..\..\.tools\uber-apk-signer.jar'
$signer = (Resolve-Path $signer).Path
$signedDir = Join-Path $work 'signed'
New-Item -ItemType Directory -Force -Path $signedDir | Out-Null

Write-Host 'signing with uber-apk-signer (debug keystore)...'
# PowerShell 5.1 turns native stderr into a terminating error under 'Stop', and
# java writes its progress to stderr, so relax the preference for this call.
$previous = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
  & java -jar $signer -a $unsigned -o $signedDir --allowResign --debug *> (Join-Path $work 'sign.log')
  $signExit = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $previous
}
Get-Content (Join-Path $work 'sign.log') -ErrorAction SilentlyContinue | Select-Object -Last 6 | ForEach-Object { Write-Host $_ }
if ($signExit -ne 0) { throw "uber-apk-signer failed with exit code $signExit" }

$signed = Get-ChildItem $signedDir -Filter *.apk | Select-Object -First 1
if ($null -eq $signed) { throw 'signer produced no APK' }

Copy-Item $signed.FullName $outFull -Force

# Verify: bundle replaced, size sane, v2 signature block present.
$verify = [System.IO.Compression.ZipFile]::OpenRead($outFull)
try {
  $entry = $verify.GetEntry('assets/index.android.bundle')
  if ($null -eq $entry) { throw 'patched APK lost the bundle entry' }
  Write-Host ("bundle in APK: {0:N0} bytes (source {1:N0})" -f $entry.Length, (Get-Item $hbc).Length)
  if ($entry.Length -ne (Get-Item $hbc).Length) { throw 'bundle size mismatch after patching' }
  Write-Host ("entries: {0}" -f $verify.Entries.Count)
} finally { $verify.Dispose() }

$bytes = [System.IO.File]::ReadAllBytes($outFull)
$magic = [System.Text.Encoding]::ASCII.GetBytes('APK Sig Block 42')
$hasBlock = $false
for ($i = $bytes.Length - $magic.Length; $i -ge 0; $i -= 1) {
  $hit = $true
  for ($j = 0; $j -lt $magic.Length; $j += 1) {
    if ($bytes[$i + $j] -ne $magic[$j]) { $hit = $false; break }
  }
  if ($hit) { $hasBlock = $true; break }
}
if (-not $hasBlock) { throw 'APK Signature Scheme v2 block missing: Android 11+ will refuse to install' }

Write-Host ("v2 signature block: present")
Write-Host ("output: {0} ({1:N1} MB)" -f $outFull, ((Get-Item $outFull).Length / 1MB))
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
