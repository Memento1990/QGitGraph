param([string]$Scope,$Result)
$ErrorActionPreference='Stop'
if ($Scope -cnotin @('installation','final')) {throw 'invalid scope'}
function Read-Evergreen {
  $client='Microsoft/EdgeUpdate/Clients/{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($key in @("HKLM:/SOFTWARE/WOW6432Node/$client","HKCU:/SOFTWARE/$client")) {
    $key=$key.Replace('/',[string][char]92)
    if (!(Test-Path -LiteralPath $key)) {continue}
    $pv=(Get-Item -LiteralPath $key).GetValue('pv')
    if (!$pv) {continue}
    if ($pv -isnot [string] -or $pv -cnotmatch '^[1-9][0-9]*[.][0-9]+[.][0-9]+[.][0-9]+$') {return 'invalid-version'}
    $bases=if ($key.StartsWith('HKLM:')) {@([Environment]::GetFolderPath('ProgramFilesX86'),$env:ProgramFiles)} else {$env:LOCALAPPDATA}
    foreach ($base in $bases) {
      if (!$base) {continue}
      $runtime="$base/Microsoft/EdgeWebView/Application/$pv/msedgewebview2.exe"
      if (!(Test-Path -LiteralPath $runtime -PathType Leaf)) {continue}
      $item=Get-Item -LiteralPath $runtime
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (MicrosoftSignature $runtime) -ne 'Valid') {return 'signature-error'}
      if ($item.VersionInfo.ProductVersion -cne $pv) {return 'version-mismatch'}
      $reader=[IO.BinaryReader]::new([IO.File]::OpenRead($item.FullName))
      try {
        $reader.BaseStream.Position=60
        $offset=$reader.ReadInt32()
        $reader.BaseStream.Position=$offset
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {return 'wrong-architecture'}
      } finally {$reader.Dispose()}
      return 'Valid'
    }
    return 'runtime-missing'
  }
  return 'registration-missing'
}
$Result.installReason='evergreen-runtime'
$state=Read-Evergreen
$Result.evergreenCheck=$state
if ($state -eq 'Valid') {$Result.evergreenSetup='existing';return}
throw 'registered Microsoft x64 runtime required'
