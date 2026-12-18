param([Parameter(Mandatory)][ValidateSet('Preview','Apply')][string]$Action)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$items = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$accepted = [Collections.Generic.List[string]]::new()
$streams = [Collections.Generic.List[IO.FileStream]]::new()
$apply = $Action -eq 'Apply'
$lock=[Threading.Mutex]::new($false,'Global\QGitGraph.LocalValidation')
if (!$lock.WaitOne(0)) {throw 'local validation already running'}
try {
  foreach ($item in $items) {
    $key = [string]$item.path
    if ($key -cnotmatch '^artifacts/(checks/[a-f0-9-]{36}/dist/(index\.html|assets/[a-zA-Z0-9_.-]+\.(css|js|woff2|png|svg))|sandbox/[a-f0-9-]{36}/input/(project|before|baseline)\.tar)$') { throw 'Unexpected artifact' }
    $file = $root
    try {
      foreach ($part in $key.Split('/')) {
        $file = [IO.Path]::Combine($file, $part)
        if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
      }
      $stream = [IO.File]::Open($file, 'Open', 'Read', 'None')
      $streams.Add($stream)
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
      if ($stream.Length -ne $item.bytes -or $hash -cne $item.sha256) { throw 'Changed artifact' }
      $accepted.Add($key)
    } catch { if ($apply) { throw } }
  }
  if ($apply) {
    for ($i=0; $i -lt $streams.Count; $i++) {
      $stream=$streams[$i]; $file=$stream.Name; $stream.Dispose()
      [IO.File]::Delete($file)
    }
  }
} finally { foreach ($stream in $streams) { $stream.Dispose() }; $lock.ReleaseMutex();$lock.Dispose() }
[Console]::WriteLine((ConvertTo-Json -InputObject $accepted.ToArray() -Compress))
