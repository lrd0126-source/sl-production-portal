<#
.SYNOPSIS
  SL전자 생산팀 3M 물동 · 데일리 Live PLAN_LIST 완전 자동 업로드 스크립트 (Windows PowerShell 5.1 기본 내장)
  - Python / Node.js / Git 설치 불필요
  - 다운로드 폴더의 최신 PLAN_LIST*.xlsx 및 *물동추이*.xlsx를 자동 감지·파싱하여
    GitHub 저장소(lrd0126-source/sl-production-portal)의 psi-data.json / daily-snapshots.json을 자동 갱신합니다.
#>

param(
  [switch]$Setup,
  [switch]$Force,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

$AppDir     = Join-Path $env:LOCALAPPDATA 'SL_PSI_AutoSync'
$ConfigPath = Join-Path $AppDir 'config.json'
$StatePath  = Join-Path $AppDir 'state.json'
$LogPath    = Join-Path $AppDir 'sync.log'
$TaskName   = 'SL_PSI_AutoSync'

$DefaultOwner  = 'lrd0126-source'
$DefaultRepo   = 'sl-production-portal'
$DefaultBranch = 'main'

if (-not (Test-Path $AppDir)) {
  New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
}

function Write-Log {
  param([string]$Message, [string]$Level = 'INFO')
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  $line = "[$ts] [$Level] $Message"
  Write-Host $line
  try {
    Add-Content -Path $LogPath -Value $line -Encoding UTF8
  } catch {}
}

function Protect-Token {
  param([string]$PlainText)
  $sec = ConvertTo-SecureString $PlainText -AsPlainText -Force
  return ConvertFrom-SecureString $sec
}

function Unprotect-Token {
  param([string]$EncryptedText)
  $sec = ConvertTo-SecureString $EncryptedText
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Save-JsonUtf8 {
  param([string]$Path, $Object)
  $json = $Object | ConvertTo-Json -Depth 10
  [IO.File]::WriteAllText($Path, $json, (New-Object Text.UTF8Encoding($false)))
}

# =========================================================================
# 1. 설치 제거 (-Uninstall)
# =========================================================================
if ($Uninstall) {
  Write-Log "자동 업로드 스케줄러 제거를 시작합니다..."
  try {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Log "Windows 작업 스케줄러($TaskName) 삭제 완료."
  } catch {
    Write-Log "작업 스케줄러 삭제 중 참고: $($_.Exception.Message)" 'WARN'
  }
  if (Test-Path $ConfigPath) { Remove-Item $ConfigPath -Force }
  if (Test-Path $StatePath)  { Remove-Item $StatePath -Force }
  Write-Log "저장된 토큰 및 설정 파일 삭제 완료."
  exit 0
}

# =========================================================================
# 2. 초기 설정 및 작업 스케줄러 등록 (-Setup)
# =========================================================================
if ($Setup) {
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host "  SL전자 생산팀 일일 PLAN_LIST 완전 자동 업로드 설치" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ""

  # 스크립트를 AppDir에 영구 복사 (원본 폴더를 삭제해도 스케줄러가 계속 동작)
  $SelfPath = $MyInvocation.MyCommand.Path
  $InstalledScript = Join-Path $AppDir 'sync-psi.ps1'
  if ($SelfPath -and (Test-Path $SelfPath) -and ($SelfPath -ne $InstalledScript)) {
    Copy-Item -Path $SelfPath -Destination $InstalledScript -Force
  }

  $existingCfg = $null
  if (Test-Path $ConfigPath) {
    try { $existingCfg = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  }

  $defaultDl = Join-Path $env:USERPROFILE 'Downloads'
  if ($existingCfg -and $existingCfg.downloadsDir) { $defaultDl = $existingCfg.downloadsDir }

  Write-Host "[1/3] GitHub Personal Access Token 입력" -ForegroundColor Yellow
  Write-Host "      (GitHub > Settings > Developer settings > Personal access tokens > Fine-grained tokens)"
  Write-Host "      권한: sl-production-portal 저장소 -> Contents: Read and write"
  if ($existingCfg -and $existingCfg.encryptedToken) {
    Write-Host "      * 기존 저장된 토큰을 그대로 쓰려면 그냥 Enter를 누르세요." -ForegroundColor DarkGray
  }
  $secInput = Read-Host "      토큰 입력 (화면에 표시되지 않음)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secInput)
  $plainToken = ''
  try { $plainToken = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim() } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }

  $encToken = ''
  if ($plainToken) {
    $encToken = Protect-Token $plainToken
  } elseif ($existingCfg -and $existingCfg.encryptedToken) {
    $encToken = $existingCfg.encryptedToken
  } else {
    Write-Host "[오류] GitHub 토큰이 입력되지 않았습니다. 설치를 중단합니다." -ForegroundColor Red
    exit 1
  }

  Write-Host ""
  Write-Host "[2/3] 기초 파일이 저장되는 폴더 경로 (기본: $defaultDl)" -ForegroundColor Yellow
  $dlInput = Read-Host "      폴더 경로 (기본값 사용 시 Enter)"
  $dlDir = if ([string]::IsNullOrWhiteSpace($dlInput)) { $defaultDl } else { $dlInput.Trim().Trim('"') }
  if (-not (Test-Path $dlDir)) {
    Write-Host "[오류] 폴더를 찾을 수 없습니다: $dlDir" -ForegroundColor Red
    exit 1
  }

  Write-Host ""
  Write-Host "[3/3] 매일 자동 업로드 실행 시각 (24시간 형식, 예: 09:00)" -ForegroundColor Yellow
  $timeInput = Read-Host "      실행 시각 (기본값 09:00 사용 시 Enter)"
  $runTime = if ([string]::IsNullOrWhiteSpace($timeInput)) { '09:00' } else { $timeInput.Trim() }
  if ($runTime -notmatch '^\d{1,2}:\d{2}$') {
    Write-Host "[안내] 시각 형식이 올바르지 않아 기본값 09:00으로 설정합니다." -ForegroundColor Yellow
    $runTime = '09:00'
  }

  $cfg = [ordered]@{
    owner          = $DefaultOwner
    repo           = $DefaultRepo
    branch         = $DefaultBranch
    downloadsDir   = $dlDir
    runTime        = $runTime
    encryptedToken = $encToken
    updatedAt      = (Get-Date).ToString('o')
  }
  Save-JsonUtf8 -Path $ConfigPath -Object $cfg

  # Windows 작업 스케줄러 등록 (지정 시각 + 30분 뒤 재확인, PC가 꺼져 있었으면 켜질 때 자동 실행)
  try {
    $parts = $runTime.Split(':')
    $dt1 = Get-Date -Hour ([int]$parts[0]) -Minute ([int]$parts[1]) -Second 0
    $dt2 = $dt1.AddMinutes(30)

    $action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$InstalledScript`""
    $trigger1 = New-ScheduledTaskTrigger -Daily -At $dt1
    $trigger2 = New-ScheduledTaskTrigger -Daily -At $dt2
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($trigger1, $trigger2) -Settings $settings -Description "SL전자 3M 물동 및 일일 Live PLAN_LIST 자동 업로드" -Force | Out-Null
    Write-Host ""
    Write-Host "[완료] 매일 $($dt1.ToString('HH:mm')) 및 $($dt2.ToString('HH:mm'))에 자동 실행되도록 등록되었습니다!" -ForegroundColor Green
    Write-Host "       (파일이 바뀌지 않았으면 자동으로 건너뛰며, PC가 나중에 켜져도 누락 없이 실행됩니다.)" -ForegroundColor DarkGray
  } catch {
    Write-Host "[경고] 작업 스케줄러 자동 등록 실패: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "       관리자 권한으로 실행하거나 '지금_수동동기화.bat'로 실행할 수 있습니다." -ForegroundColor Yellow
  }

  Write-Host ""
  Write-Host "지금 바로 첫 동기화 테스트를 실행합니다..." -ForegroundColor Cyan
  $Force = $true
}

# =========================================================================
# 3. 설정 로드
# =========================================================================
if (-not (Test-Path $ConfigPath)) {
  Write-Log "설정 파일이 없습니다. 먼저 '자동업로드_설치.bat'을 실행해 주세요." 'ERROR'
  exit 1
}

$Config = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$Token  = Unprotect-Token $Config.encryptedToken
$Owner  = $Config.owner
$Repo   = $Config.repo
$Branch = $Config.branch
$DlDir  = $Config.downloadsDir

if (-not (Test-Path $DlDir)) {
  Write-Log "다운로드 폴더를 찾을 수 없습니다: $DlDir" 'ERROR'
  exit 1
}

$SyncState = @{ lastPlanSig = ''; last3mSig = '' }
if (Test-Path $StatePath) {
  try {
    $stObj = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($stObj.lastPlanSig) { $SyncState.lastPlanSig = [string]$stObj.lastPlanSig }
    if ($stObj.last3mSig)   { $SyncState.last3mSig   = [string]$stObj.last3mSig }
  } catch {}
}

# =========================================================================
# 4. 다운로드 폴더에서 최신 엑셀 파일 탐색
# =========================================================================
function Get-FileSignature {
  param($FileInfo)
  if (-not $FileInfo) { return '' }
  return "$($FileInfo.Name)|$($FileInfo.Length)|$($FileInfo.LastWriteTimeUtc.ToString('o'))"
}

$planFile = Get-ChildItem -Path $DlDir -Filter '*PLAN_LIST*.xlsx' -File -ErrorAction SilentlyContinue |
  Where-Object { -not $_.Name.StartsWith('~$') } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

$m3File = Get-ChildItem -Path $DlDir -Filter '*물동추이*.xlsx' -File -ErrorAction SilentlyContinue |
  Where-Object { -not $_.Name.StartsWith('~$') } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

if (-not $planFile -and -not $m3File) {
  Write-Log "다운로드 폴더($DlDir)에 PLAN_LIST*.xlsx 또는 *물동추이*.xlsx 파일이 없습니다." 'WARN'
  exit 0
}

$planSig = Get-FileSignature $planFile
$m3Sig   = Get-FileSignature $m3File

$planChanged = ($planFile -and ($Force -or ($planSig -ne $SyncState.lastPlanSig)))
$m3Changed   = ($m3File   -and ($Force -or ($m3Sig   -ne $SyncState.last3mSig)))

if (-not $planChanged -and -not $m3Changed) {
  Write-Log "변경된 새 엑셀 파일이 없습니다. (최근 PLAN_LIST: $($planFile.Name)) — 건너뜀"
  exit 0
}

Write-Log "동기화 대상 감지 — PLAN_LIST 변경: $planChanged ($($planFile.Name)) / 3M 물동추이 변경: $m3Changed ($($m3File.Name))"

# =========================================================================
# 5. .xlsx 네이티브 XML 스트리밍 파서 (외부 프로그램 불필요)
# =========================================================================
function Read-XlsxSheetRows {
  param(
    [string]$FilePath,
    [bool]$PreferLatestWeek = $false
  )

  # 엑셀에서 파일이 열려 있어도 읽기 실패하지 않도록 임시 복사본 사용
  $tmpPath = Join-Path $env:TEMP ("sl_psi_" + [Guid]::NewGuid().ToString('N') + ".xlsx")
  $srcStream = [IO.File]::Open($FilePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try {
    $dstStream = [IO.File]::Create($tmpPath)
    try { $srcStream.CopyTo($dstStream) } finally { $dstStream.Dispose() }
  } finally {
    $srcStream.Dispose()
  }

  $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpPath)
  try {
    # 5-1. sharedStrings.xml 로드
    $sharedStrings = New-Object System.Collections.Generic.List[string]
    $ssEntry = $zip.GetEntry('xl/sharedStrings.xml')
    if ($ssEntry) {
      $ssStream = $ssEntry.Open()
      try {
        $xr = [System.Xml.XmlReader]::Create($ssStream)
        $inSi = $false
        $sb = New-Object System.Text.StringBuilder
        while ($xr.Read()) {
          if ($xr.NodeType -eq [System.Xml.XmlNodeType]::Element) {
            if ($xr.LocalName -eq 'si') {
              $inSi = $true
              [void]$sb.Clear()
            } elseif ($inSi -and $xr.LocalName -eq 't') {
              [void]$sb.Append($xr.ReadElementContentAsString())
            }
          } elseif ($xr.NodeType -eq [System.Xml.XmlNodeType]::EndElement -and $xr.LocalName -eq 'si') {
            $sharedStrings.Add($sb.ToString())
            $inSi = $false
          }
        }
        $xr.Close()
      } finally { $ssStream.Dispose() }
    }

    # 5-2. workbook.xml & rels에서 시트 선택
    $wbEntry = $zip.GetEntry('xl/workbook.xml')
    $relsEntry = $zip.GetEntry('xl/_rels/workbook.xml.rels')
    if (-not $wbEntry -or -not $relsEntry) {
      throw "유효한 xlsx 구조가 아닙니다: $FilePath"
    }

    $wbDoc = New-Object System.Xml.XmlDocument
    $s1 = $wbEntry.Open(); try { $wbDoc.Load($s1) } finally { $s1.Dispose() }
    $relsDoc = New-Object System.Xml.XmlDocument
    $s2 = $relsEntry.Open(); try { $relsDoc.Load($s2) } finally { $s2.Dispose() }

    $relMap = @{}
    foreach ($rel in $relsDoc.GetElementsByTagName('Relationship')) {
      $relMap[$rel.GetAttribute('Id')] = $rel.GetAttribute('Target')
    }

    $sheets = @()
    foreach ($sh in $wbDoc.GetElementsByTagName('sheet')) {
      $sName = $sh.GetAttribute('name')
      $rId = $sh.GetAttribute('id', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships')
      if (-not $rId) { $rId = $sh.GetAttribute('r:id') }
      $target = $relMap[$rId]
      if ($target) {
        $target = $target.TrimStart('/')
        if (-not $target.StartsWith('xl/')) { $target = 'xl/' + $target }
        $sheets += [pscustomobject]@{ Name = $sName; Target = $target }
      }
    }

    if ($sheets.Count -eq 0) { throw "시트를 찾을 수 없습니다: $FilePath" }

    $chosen = $sheets[0]
    if ($PreferLatestWeek) {
      $bestWk = -1
      foreach ($s in $sheets) {
        if ($s.Name -match '(\d+)\s*주차.*물동') {
          $wkNum = [int]$Matches[1]
          if ($wkNum -gt $bestWk) {
            $bestWk = $wkNum
            $chosen = $s
          }
        }
      }
    }

    # 5-3. 대상 시트 스트리밍 파싱
    $sheetEntry = $zip.GetEntry($chosen.Target)
    if (-not $sheetEntry) { throw "시트 경로를 찾을 수 없습니다: $($chosen.Target)" }

    $rows = @{}
    $shStream = $sheetEntry.Open()
    try {
      $xr = [System.Xml.XmlReader]::Create($shStream)
      $curRowNum = 0
      $curRow = $null
      $curCol = ''
      $curType = ''
      while ($xr.Read()) {
        if ($xr.NodeType -eq [System.Xml.XmlNodeType]::Element) {
          switch ($xr.LocalName) {
            'row' {
              $rAttr = $xr.GetAttribute('r')
              if ($rAttr) { $curRowNum = [int]$rAttr } else { $curRowNum++ }
              $curRow = @{}
              $rows[$curRowNum] = $curRow
            }
            'c' {
              $ref = $xr.GetAttribute('r')
              $curType = $xr.GetAttribute('t')
              if ($ref -and $ref -match '^([A-Z]+)') {
                $curCol = $Matches[1]
              } else {
                $curCol = ''
              }
            }
            'v' {
              if ($curRow -and $curCol) {
                $rawVal = $xr.ReadElementContentAsString()
                if ($curType -eq 's') {
                  $idx = [int]$rawVal
                  if ($idx -ge 0 -and $idx -lt $sharedStrings.Count) {
                    $curRow[$curCol] = $sharedStrings[$idx]
                  }
                } else {
                  $curRow[$curCol] = $rawVal
                }
              }
            }
            'is' {
              if ($curRow -and $curCol -and $curType -eq 'inlineStr') {
                $curRow[$curCol] = $xr.ReadElementContentAsString()
              }
            }
          }
        }
      }
      $xr.Close()
    } finally { $shStream.Dispose() }

    return [pscustomobject]@{
      SheetName = $chosen.Name
      Rows      = $rows
    }
  } finally {
    $zip.Dispose()
    Remove-Item -Path $tmpPath -Force -ErrorAction SilentlyContinue
  }
}

function To-Num {
  param($Val)
  if ($null -eq $Val) { return 0.0 }
  $s = ([string]$Val).Trim().Replace(',', '')
  if (-not $s) { return 0.0 }
  $out = 0.0
  if ([double]::TryParse($s, [Globalization.NumberStyles]::Any, [Globalization.CultureInfo]::InvariantCulture, [ref]$out)) {
    return $out
  }
  return 0.0
}

function Extract-PlanDate {
  param($FileInfo)
  if ($FileInfo.Name -match '(20\d{2})(\d{2})(\d{2})') {
    return "$($Matches[1])-$($Matches[2])-$($Matches[3])"
  }
  if ($FileInfo.Name -match '(20\d{2})-(\d{2})-(\d{2})') {
    return "$($Matches[1])-$($Matches[2])-$($Matches[3])"
  }
  return $FileInfo.LastWriteTime.ToString('yyyy-MM-dd')
}

function Build-DatesMeta {
  param([string]$StartDateStr, [string[]]$DateCols)
  $dowKor = @('일','월','화','수','목','금','토')
  $dt = [DateTime]::ParseExact($StartDateStr, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
  $list = @()
  for ($i = 0; $i -lt $DateCols.Count; $i++) {
    $cur = $dt.AddDays($i)
    $dowIdx = [int]$cur.DayOfWeek
    $list += [ordered]@{
      col       = $DateCols[$i]
      label     = $cur.ToString('MM/dd')
      dow       = $dowKor[$dowIdx]
      isWeekend = ($dowIdx -eq 0 -or $dowIdx -eq 6)
      month     = $cur.Month
    }
  }
  return $list
}

# =========================================================================
# 6. GitHub REST API 헬퍼
# =========================================================================
$GhHeaders = @{
  Authorization          = "Bearer $Token"
  Accept                 = 'application/vnd.github+json'
  'X-GitHub-Api-Version' = '2022-11-28'
  'User-Agent'           = 'SL-PSI-AutoSync/1.0'
}

function Get-GitHubJson {
  param([string]$RepoPath)
  $url = "https://api.github.com/repos/$Owner/$Repo/contents/$RepoPath`?ref=$Branch"
  $res = Invoke-RestMethod -Uri $url -Headers $GhHeaders -Method Get
  $b64 = ($res.content -replace '\s', '')
  $bytes = [Convert]::FromBase64String($b64)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  return [pscustomobject]@{
    Sha  = $res.sha
    Data = ($text | ConvertFrom-Json)
  }
}

function Put-GitHubJson {
  param([string]$RepoPath, [string]$Sha, $DataObj, [string]$CommitMsg)
  $url = "https://api.github.com/repos/$Owner/$Repo/contents/$RepoPath"
  $jsonText = $DataObj | ConvertTo-Json -Depth 10 -Compress
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($jsonText))
  $bodyObj = [ordered]@{
    message = $CommitMsg
    content = $b64
    branch  = $Branch
  }
  if ($Sha) { $bodyObj.sha = $Sha }
  $bodyJson = $bodyObj | ConvertTo-Json -Depth 5
  $bodyBytes = [Text.Encoding]::UTF8.GetBytes($bodyJson)
  $null = Invoke-RestMethod -Uri $url -Headers $GhHeaders -Method Put -Body $bodyBytes -ContentType 'application/json; charset=utf-8'
}

# =========================================================================
# 7. 기존 GitHub 데이터 가져오기 및 병합
# =========================================================================
Write-Log "GitHub에서 기존 대시보드 데이터를 불러오는 중..."
$psiRemote  = Get-GitHubJson 'psi-dashboard/data/psi-data.json'
$snapRemote = Get-GitHubJson 'psi-dashboard/data/daily-snapshots.json'

$psiData  = $psiRemote.Data
$snapData = $snapRemote.Data

# 기존 items를 Hashtable(pn -> ordered hashtable)로 변환
$byPn = @{}
foreach ($it in $psiData.items) {
  $byPn[$it.pn] = [ordered]@{
    pn    = [string]$it.pn
    in3m  = [int]$it.in3m
    cat   = [string]$it.cat
    model = [string]$it.model
    part  = [string]$it.part
    proj  = [string]$it.proj
    ratio = [double]$it.ratio
    lines = @($it.lines)
    m12   = [int]$it.m12
    m01   = [int]$it.m01
    m02   = [int]$it.m02
    m12a  = [int]$it.m12a
    m01a  = [int]$it.m01a
    m02a  = [int]$it.m02a
    b31   = [int]$it.b31
    b31a  = [int]$it.b31a
    q     = [int]$it.q
    r     = [int]$it.r
    pod   = [int]$it.pod
    poo   = [int]$it.poo
    shd   = [int]$it.shd
    sho   = [int]$it.sho
    d     = @($it.d)
    wh    = @($it.wh)
  }
}

$commitNotes = @()

# 7-1. 3M 이동물동 업데이트
if ($m3Changed) {
  Write-Log "3M 물동추이 파싱 중: $($m3File.Name)"
  $parsed3m = Read-XlsxSheetRows -FilePath $m3File.FullName -PreferLatestWeek $true
  $cnt3m = 0
  foreach ($rKey in ($parsed3m.Rows.Keys | Sort-Object)) {
    if ($rKey -le 1) { continue }
    $row = $parsed3m.Rows[$rKey]
    $pn = ([string]$row['A']).Trim().ToUpper()
    if (-not $pn -or $pn -eq 'P/NO') { continue }

    $ratio = To-Num $row['D']
    $m12   = [int][Math]::Round((To-Num $row['E']))
    $m01   = [int][Math]::Round((To-Num $row['F']))
    $m02   = [int][Math]::Round((To-Num $row['G']))
    $rawI  = To-Num $row['I']
    $rawJ  = To-Num $row['J']
    $rawK  = To-Num $row['K']
    $m12a  = [int][Math]::Round($(if ($rawI -gt 0) { $rawI } else { $m12 * $ratio }))
    $m01a  = [int][Math]::Round($(if ($rawJ -gt 0) { $rawJ } else { $m01 * $ratio }))
    $m02a  = [int][Math]::Round($(if ($rawK -gt 0) { $rawK } else { $m02 * $ratio }))

    if (-not $byPn.ContainsKey($pn)) {
      $byPn[$pn] = [ordered]@{
        pn    = $pn
        in3m  = 1
        cat   = '세탁기·건조기'
        model = '-'
        part  = '-'
        proj  = ''
        ratio = $ratio
        lines = @()
        m12   = $m12; m01 = $m01; m02 = $m02
        m12a  = $m12a; m01a = $m01a; m02a = $m02a
        b31   = $m01; b31a = $m01a
        q     = 0; r = 0; pod = 0; poo = 0; shd = 0; sho = 0
        d     = @(0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)
        wh    = @()
      }
    }
    $cur = $byPn[$pn]
    $cur.in3m  = 1
    if ($row['B']) { $cur.model = ([string]$row['B']).Trim() }
    if ($row['C']) { $cur.part  = ([string]$row['C']).Trim() }
    $cur.ratio = $ratio
    $cur.m12   = $m12;  $cur.m01  = $m01;  $cur.m02  = $m02
    $cur.m12a  = $m12a; $cur.m01a = $m01a; $cur.m02a = $m02a
    $cnt3m++
  }
  $psiData.meta.f1Name = "$($m3File.Name) ($($parsed3m.SheetName))"
  $commitNotes += "3M물동($($parsed3m.SheetName))"
  Write-Log "3M 물동추이 파싱 완료: ${cnt3m}개 품번 (시트: $($parsed3m.SheetName))"
}

# 7-2. 일일 Live PLAN_LIST 업데이트 & 스냅샷 저장
$planDate = [string]$psiData.meta.planDate
if ($planChanged) {
  Write-Log "일일 PLAN_LIST 파싱 중: $($planFile.Name)"
  $parsedLive = Read-XlsxSheetRows -FilePath $planFile.FullName -PreferLatestWeek $false
  $dateCols = @('T','U','V','W','X','Y','Z','AA','AB','AC','AD','AE','AF','AG','AH','AI','AJ','AK','AL','AM','AN','AO','AP','AQ','AR','AS','AT','AU','AV','AW','AX')
  $planDate = Extract-PlanDate $planFile
  $datesMeta = Build-DatesMeta -StartDateStr $planDate -DateCols $dateCols

  $snapPns = [ordered]@{}
  $totalStockAll = 0
  $totalPlanAll  = 0

  foreach ($rKey in ($parsedLive.Rows.Keys | Sort-Object)) {
    if ($rKey -le 2) { continue }
    $row = $parsedLive.Rows[$rKey]
    $pn = ([string]$row['B']).Trim().ToUpper()
    if (-not $pn -or $pn -eq 'GRAND TOTAL') { continue }

    $planR  = [int][Math]::Round((To-Num $row['R']))
    $stockQ = [int][Math]::Round((To-Num $row['Q']))
    $ln     = ([string]$row['A']).Trim()

    $totalStockAll += $stockQ
    $totalPlanAll  += $planR

    if (-not $snapPns.Contains($pn)) {
      $snapPns[$pn] = [ordered]@{
        r     = 0
        q     = 0
        d     = @(0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)
        lines = New-Object System.Collections.Generic.List[string]
        pod   = 0
        poo   = 0
        shd   = 0
        sho   = 0
      }
    }
    $rec = $snapPns[$pn]
    if ($ln -and $ln -ne '재고' -and -not $rec.lines.Contains($ln)) {
      $rec.lines.Add($ln)
    }
    $rec.q   += $stockQ
    $rec.r   += $planR
    $rec.pod += [int][Math]::Round((To-Num $row['C']) + (To-Num $row['D']) + (To-Num $row['G']))
    $rec.poo += [int][Math]::Round((To-Num $row['E']) + (To-Num $row['F']))
    $rec.shd += [int][Math]::Round((To-Num $row['M']) + (To-Num $row['N']))
    $rec.sho += [int][Math]::Round((To-Num $row['O']) + (To-Num $row['P']))
    for ($i = 0; $i -lt $dateCols.Count; $i++) {
      $rec.d[$i] += [int][Math]::Round((To-Num $row[$dateCols[$i]]))
    }
  }

  # List[string] -> string[] 변환 (JSON 직렬화 정리)
  foreach ($k in @($snapPns.Keys)) {
    $snapPns[$k].lines = @($snapPns[$k].lines)
  }

  # 기존 byPn의 Live 수량 초기화 후 새 PLAN_LIST 반영
  foreach ($k in @($byPn.Keys)) {
    $it = $byPn[$k]
    if ($snapPns.Contains($k)) {
      $rec = $snapPns[$k]
      $it.r     = $rec.r
      $it.q     = $rec.q
      $it.d     = $rec.d
      $it.lines = $rec.lines
      $it.pod   = $rec.pod
      $it.poo   = $rec.poo
      $it.shd   = $rec.shd
      $it.sho   = $rec.sho
    } else {
      $it.r     = 0
      $it.q     = 0
      $it.d     = @(0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)
      $it.lines = @()
      $it.pod   = 0; $it.poo = 0; $it.shd = 0; $it.sho = 0
    }
  }
  # 3M에 없던 신규 돌발 품번 추가
  foreach ($k in $snapPns.Keys) {
    if (-not $byPn.ContainsKey($k)) {
      $rec = $snapPns[$k]
      if ($rec.r -gt 0 -or $rec.q -gt 0) {
        $byPn[$k] = [ordered]@{
          pn    = $k
          in3m  = 0
          cat   = '미분류(Live단독)'
          model = '-'
          part  = '-'
          proj  = ''
          ratio = 1.0
          lines = $rec.lines
          m12   = 0; m01 = 0; m02 = 0
          m12a  = 0; m01a = 0; m02a = 0
          b31   = 0; b31a = 0
          q     = $rec.q
          r     = $rec.r
          pod   = $rec.pod; poo = $rec.poo; shd = $rec.shd; sho = $rec.sho
          d     = $rec.d
          wh    = @()
        }
      }
    }
  }

  $endDateStr = ([DateTime]::ParseExact($planDate, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)).AddDays($dateCols.Count - 1).ToString('yyyy-MM-dd')
  $psiData.meta.f2Name            = $planFile.Name
  $psiData.meta.planDate          = $planDate
  $psiData.meta.horizon           = "$planDate ~ $endDateStr ($($dateCols.Count)일)"
  $psiData.meta.totalStockAllRows = $totalStockAll
  $psiData.meta.totalPlanAllRows  = $totalPlanAll
  $psiData.dates                  = $datesMeta

  # 일일 스냅샷 누적 저장 (최근 90일 유지)
  $snapMap = @{}
  if ($snapData.snapshots) {
    foreach ($s in $snapData.snapshots) {
      if ($s -and $s.date) { $snapMap[[string]$s.date] = $s }
    }
  }
  $snapMap[$planDate] = [ordered]@{
    date     = $planDate
    fileName = $planFile.Name
    savedAt  = (Get-Date).ToString('o')
    dates    = $datesMeta
    pns      = $snapPns
  }

  $sortedDates = @($snapMap.Keys | Sort-Object)
  if ($sortedDates.Count -gt 90) {
    $sortedDates = $sortedDates[($sortedDates.Count - 90)..($sortedDates.Count - 1)]
  }
  $snapList = @()
  foreach ($dtKey in $sortedDates) { $snapList += $snapMap[$dtKey] }

  $snapData = [ordered]@{
    updatedAt = $planDate
    note      = 'SL전자 생산팀 자동 업로드 일일 Live 스냅샷 누적 파일 (최근 90일 보관)'
    snapshots = $snapList
  }

  $commitNotes += "Live($planDate)"
  Write-Log "PLAN_LIST 파싱 완료: $($snapPns.Count)개 품번 / 기준일 $planDate / 총계획 $totalPlanAll / 총재고 $totalStockAll"
}

$psiOut = [ordered]@{
  meta  = $psiData.meta
  dates = $psiData.dates
  items = @($byPn.Values)
}

# =========================================================================
# 8. GitHub에 자동 커밋 & 업로드
# =========================================================================
$commitMsg = "auto: 일일 PSI 자동 동기화 - $($commitNotes -join ', ')"
Write-Log "GitHub 업로드 중 (psi-data.json)..."
Put-GitHubJson -RepoPath 'psi-dashboard/data/psi-data.json' -Sha $psiRemote.Sha -DataObj $psiOut -CommitMsg $commitMsg

if ($planChanged) {
  Write-Log "GitHub 업로드 중 (daily-snapshots.json)..."
  Put-GitHubJson -RepoPath 'psi-dashboard/data/daily-snapshots.json' -Sha $snapRemote.Sha -DataObj $snapData -CommitMsg "$commitMsg (스냅샷 누적)"
}

# 동기화 상태 기록
if ($planChanged) { $SyncState.lastPlanSig = $planSig }
if ($m3Changed)   { $SyncState.last3mSig   = $m3Sig }
Save-JsonUtf8 -Path $StatePath -Object $SyncState

Write-Log "자동 업로드 완료! 약 1분 뒤 라이브 대시보드에 자동 반영됩니다."
Write-Log "URL: https://$Owner.github.io/$Repo/psi-dashboard/"
