# InfoCard 安装包报错 "Error writing temporary file. Make sure your temp folder is valid." 一键排查/修复
# 用法（右键"使用 PowerShell 运行"，或在本目录执行）：
#   .\fix-nsis-temp.ps1                      # 只排查并给出结论
#   .\fix-nsis-temp.ps1 -RunInstaller        # 排查 -> 修复临时目录 -> 直接用修好的环境启动安装
#   .\fix-nsis-temp.ps1 -InstallerPath "D:\InfoCard_2.0.0_x64-setup.exe" -RunInstaller
param(
    [string]$InstallerPath = "",
    [switch]$RunInstaller
)

$ErrorActionPreference = "Continue"
$ok   = @()
$bad  = @()
$tips = @()

function Line([string]$t) { Write-Host $t }

Write-Host "===============================================" -ForegroundColor Cyan
Write-Host " InfoCard 安装包 临时目录诊断" -ForegroundColor Cyan
Write-Host "===============================================" -ForegroundColor Cyan

# ---------- 1. TEMP / TMP ----------
Write-Host "`n[1/5] 检查 TEMP / TMP 环境变量" -ForegroundColor Yellow
foreach ($name in @("TEMP", "TMP")) {
    $v = [Environment]::GetEnvironmentVariable($name, "Process")
    if ([string]::IsNullOrWhiteSpace($v)) {
        $bad += "$name 为空"
        Write-Host "  $name = <空>   <-- 有问题" -ForegroundColor Red
        continue
    }
    Write-Host "  $name = $v"
    if (-not (Test-Path -LiteralPath $v)) {
        $bad += "$name 指向的目录不存在: $v"
        Write-Host "      目录不存在  <-- 有问题" -ForegroundColor Red
        continue
    }
    try {
        $probe = Join-Path $v ("_ic_probe_{0}.tmp" -f [guid]::NewGuid().ToString("N"))
        [System.IO.File]::WriteAllText($probe, "ok")
        Remove-Item -LiteralPath $probe -Force
        $ok += "$name 可写: $v"
        Write-Host "      存在且可写 OK" -ForegroundColor Green
    } catch {
        $bad += "$name 目录不可写: $v"
        Write-Host "      存在但不可写(被拦截/权限不足)  <-- 有问题" -ForegroundColor Red
    }
    if ($v -match '^\\\\') {
        $bad += "$name 指向网络路径(UNC): $v"
        Write-Host "      指向网络共享路径  <-- 有问题" -ForegroundColor Red
    }
}

# ---------- 2. 磁盘空间 ----------
Write-Host "`n[2/5] 检查磁盘剩余空间（安装解压约需 400MB 以上）" -ForegroundColor Yellow
$drives = @()
foreach ($v in @($env:TEMP, $env:TMP) | Where-Object { $_ }) {
    try { $drives += ([System.IO.Path]::GetPathRoot((Resolve-Path -LiteralPath $v -ErrorAction Stop).Path)) } catch {}
}
$drives += ([System.IO.Path]::GetPathRoot($env:SystemDrive + "\"))
$drives = $drives | Where-Object { $_ } | Sort-Object -Unique
foreach ($d in $drives) {
    try {
        $di = New-Object System.IO.DriveInfo($d)
        $freeMB = [math]::Round($di.AvailableFreeSpace / 1MB, 0)
        $color = if ($freeMB -lt 500) { "Red" } else { "Green" }
        Write-Host ("  {0} 可用 {1} MB" -f $d, $freeMB) -ForegroundColor $color
        if ($freeMB -lt 500) { $bad += "$d 剩余空间不足 500MB" }
    } catch {
        Write-Host ("  {0} 无法读取容量（可能是光驱/网络盘/已拔出的U盘）" -f $d) -ForegroundColor Red
        $bad += "$d 无法读取容量"
    }
}

# ---------- 3. 定位安装包 ----------
Write-Host "`n[3/5] 定位安装包" -ForegroundColor Yellow
$candidates = @()
if ($InstallerPath) { $candidates += $InstallerPath }
else {
    foreach ($base in @("$env:USERPROFILE\Desktop", "$env:USERPROFILE\Downloads", "$env:USERPROFILE\Documents")) {
        if (Test-Path -LiteralPath $base) {
            $candidates += (Get-ChildItem -LiteralPath $base -Filter "InfoCard_*setup.exe" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -ExpandProperty FullName)
        }
    }
}
$installer = $candidates | Select-Object -First 1
if (-not $installer) {
    $tips += "没找到安装包。请把 InfoCard_2.0.0_x64-setup.exe 复制到桌面/下载 后重跑，或用 -InstallerPath 指定。"
    Write-Host "  未找到 InfoCard_*setup.exe" -ForegroundColor Red
} else {
    Write-Host "  $installer"
    $fi = Get-Item -LiteralPath $installer
    Write-Host ("  大小 {0} MB   修改时间 {1}" -f [math]::Round($fi.Length/1MB,2), $fi.LastWriteTime)
    $expected = "88EE4AD03617443D52A857115B7097F9C04DC9F221A940AE980B0D438842CFC7"
    $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
    Write-Host "  SHA256 $hash"
    if ($hash -eq $expected) {
        $ok += "安装包完整（SHA256 匹配）"
        Write-Host "  与官方构建一致 OK" -ForegroundColor Green
    } else {
        $bad += "安装包 SHA256 与官方构建不一致（传输损坏或被改动）"
        Write-Host "  与官方构建不一致！请重新拷贝（期望 88EE4AD0...CFC7）" -ForegroundColor Red
    }
    if ($installer -match '\.zip\\|\.rar\\|\.7z\\') {
        $bad += "安装包在压缩包内部直接运行"
        Write-Host "  当前在压缩包内部路径，必须先解压出来  <-- 有问题" -ForegroundColor Red
    }
    if ($installer -match '^\\\\') {
        $bad += "安装包位于网络共享路径"
        Write-Host "  位于网络共享路径，建议先复制到本机硬盘  <-- 有问题" -ForegroundColor Red
    }
}

# ---------- 4. 安全软件 ----------
Write-Host "`n[4/5] 检查常见拦截软件" -ForegroundColor Yellow
$av = Get-CimInstance -ClassName AntiVirusProduct -Namespace "root\SecurityCenter2" -ErrorAction SilentlyContinue
if ($av) {
    foreach ($a in $av) { Write-Host ("  已启用: {0}  (状态 {1})" -f $a.displayName, $a.productState) }
    $tips += "若杀毒软件开着'受控文件夹访问'/弹窗拦截，请允许安装包写入 %TEMP% 和安装目录。"
} else {
    Write-Host "  未读取到安全中心信息（可能被精简版系统关闭）"
}

# ---------- 5. 修复 ----------
Write-Host "`n[5/5] 修复建议" -ForegroundColor Yellow
$tempCandidates = @(
    (Join-Path $env:LOCALAPPDATA "InfoCardInstallTemp"),
    (Join-Path $env:USERPROFILE "AppData\Local\InfoCardInstallTemp"),
    "C:\ICInstallTemp",
    (Join-Path $env:SystemDrive "ICInstallTemp")
)
$fixTemp = $null
foreach ($cand in ($tempCandidates | Where-Object { $_ } | Sort-Object -Unique)) {
    try {
        if (-not (Test-Path -LiteralPath $cand)) {
            New-Item -ItemType Directory -Path $cand -Force -ErrorAction Stop | Out-Null
        }
        $probe = Join-Path $cand ("_ic_probe_{0}.tmp" -f [guid]::NewGuid().ToString("N"))
        [System.IO.File]::WriteAllText($probe, "ok")
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        $fixTemp = $cand
        break
    } catch { }
}
if ($fixTemp) {
    Write-Host "  备用临时目录已就绪: $fixTemp" -ForegroundColor Green
} else {
    Write-Host "  备用临时目录创建失败（尝试过 $($tempCandidates.Count) 个位置）" -ForegroundColor Red
    $tips += "所有备用临时目录都建不了，几乎可以确定是杀毒软件'受控文件夹访问'或组策略在拦写入，请临时关闭后重试。"
}

Write-Host "`n================ 诊断结果 ================" -ForegroundColor Cyan
if ($ok.Count)  { Write-Host "正常项:" -ForegroundColor Green;  $ok  | ForEach-Object { Write-Host "  [OK] $_" -ForegroundColor Green } }
if ($bad.Count) { Write-Host "问题项:" -ForegroundColor Red;    $bad | ForEach-Object { Write-Host "  [!!] $_" -ForegroundColor Red } }
if ($tips.Count) { Write-Host "提示:" -ForegroundColor Yellow;  $tips | ForEach-Object { Write-Host "  - $_" } }
if (-not $bad.Count) { Write-Host "未发现明显问题，若仍报错请优先怀疑杀毒软件拦截，或用下面的方式强制换临时目录。" -ForegroundColor Yellow }

# ---------- 用修好的环境启动安装 ----------
if ($RunInstaller -and $installer -and $fixTemp) {
    Write-Host "`n[启动] 使用 $fixTemp 作为临时目录启动安装..." -ForegroundColor Cyan
    $env:TEMP = $fixTemp
    $env:TMP  = $fixTemp
    try {
        Start-Process -FilePath $installer -WorkingDirectory (Split-Path -LiteralPath $installer -Parent) | Out-Null
        Write-Host "  已启动，请在弹窗里继续安装。" -ForegroundColor Green
    } catch {
        Write-Host "  启动失败: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "  请手动执行：`$env:TEMP='$fixTemp'; & '$installer'" -ForegroundColor Yellow
    }
} elseif ($installer -and $fixTemp) {
    Write-Host "`n[手动修复命令] 复制下面整行到 PowerShell 执行，可绕过坏掉的 TEMP：" -ForegroundColor Cyan
    Write-Host ("  `$env:TEMP='{0}'; `$env:TMP='{0}'; & '{1}'" -f $fixTemp, $installer) -ForegroundColor White
} elseif ($installer) {
    Write-Host "`n[手动修复命令] 先手动建一个临时目录（例如 C:\T），再执行：" -ForegroundColor Cyan
    Write-Host ("  `$env:TEMP='C:\T'; `$env:TMP='C:\T'; & '{0}'" -f $installer) -ForegroundColor White
}

Write-Host "`n按回车退出..."
try { Read-Host | Out-Null } catch {}
