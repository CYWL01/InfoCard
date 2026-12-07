Add-Type -AssemblyName System.Drawing

$root = 'C:\Users\itymi\Desktop\InfoCard'
$logoPath = Join-Path $root 'src\assets\brand\logo\logo-mark-512.png'
$outDir = Join-Path $root 'installer'
$logo = [System.Drawing.Image]::FromFile($logoPath)

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

# ---------- 左栏大图 164 x 314 ----------
$w = 164; $h = 314
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias

$rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
$c1 = [System.Drawing.Color]::FromArgb(255, 0, 122, 255)
$c2 = [System.Drawing.Color]::FromArgb(255, 84, 166, 255)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $c1, $c2, 90)
$g.FillRectangle($brush, $rect)
$brush.Dispose()

# 顶部与底部柔光
$glow = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.Rectangle(0, 0, $w, 90)),
  [System.Drawing.Color]::FromArgb(46, 255, 255, 255),
  [System.Drawing.Color]::FromArgb(0, 255, 255, 255),
  90)
$g.FillRectangle($glow, 0, 0, $w, 90)
$glow.Dispose()

# 白色圆角徽标板
$badgeW = 104; $badgeH = 104
$bx = ($w - $badgeW) / 2; $by = 74
$badgeRect = New-Object System.Drawing.RectangleF($bx, $by, $badgeW, $badgeH)
$path = New-RoundedPath $bx $by $badgeW $badgeH 24
$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$g.FillPath($white, $path)

# 阴影感：徽标板外一圈淡淡的亮边
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(70, 255, 255, 255), 1.2)
$g.DrawPath($pen, $path)
$pen.Dispose()

# logo 绘在徽标板内
$inner = 74
$ix = $bx + ($badgeW - $inner) / 2
$iy = $by + ($badgeH - $inner) / 2
$dest = New-Object System.Drawing.Rectangle([int]$ix, [int]$iy, [int]$inner, [int]$inner)
$g.DrawImage($logo, $dest)

# 文字：InfoCard
$fontBig = New-Object System.Drawing.Font('Segoe UI Semibold', 15, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$fontSmall = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Near
$whiteSoft = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(242, 255, 255, 255))
$whiteDim = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(178, 255, 255, 255))
$g.DrawString('InfoCard', $fontBig, $whiteSoft, (New-Object System.Drawing.RectangleF(0, 198, $w, 30)), $sf)
$g.DrawString('Clipboard · OCR · Translate', $fontSmall, $whiteDim, (New-Object System.Drawing.RectangleF(-6, 224, ([single]($w + 12)), 24)), $sf)

# 底部说明
$fontFoot = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$whiteFoot = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(150, 255, 255, 255))
$g.DrawString('本地运行 · 数据不出本机', $fontFoot, $whiteFoot, (New-Object System.Drawing.RectangleF(0, 280, $w, 20)), $sf)

$g.Dispose()
$bmp.Save((Join-Path $outDir 'wizard-large.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$bmp.Dispose()

# ---------- 右上小图 55 x 55 ----------
$w2 = 55; $h2 = 55
$bmp2 = New-Object System.Drawing.Bitmap($w2, $h2)
$g2 = [System.Drawing.Graphics]::FromImage($bmp2)
$g2.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

$rect2 = New-Object System.Drawing.Rectangle(0, 0, $w2, $h2)
$b2 = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect2, $c1, $c2, 90)
$g2.FillRectangle($b2, $rect2)
$b2.Dispose()

$pad = 6
$p2 = New-RoundedPath $pad $pad ($w2 - $pad * 2) ($h2 - $pad * 2) 10
$g2.FillPath($white, $p2)
$g2.DrawImage($logo, (New-Object System.Drawing.Rectangle(11, 11, 33, 33)))
$g2.Dispose()
$bmp2.Save((Join-Path $outDir 'wizard-small.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$bmp2.Dispose()

$white.Dispose(); $whiteSoft.Dispose(); $whiteDim.Dispose(); $whiteFoot.Dispose()
$fontBig.Dispose(); $fontSmall.Dispose(); $fontFoot.Dispose(); $sf.Dispose()
$logo.Dispose()

Get-ChildItem (Join-Path $outDir 'wizard-*.bmp') | Select-Object Name, Length
