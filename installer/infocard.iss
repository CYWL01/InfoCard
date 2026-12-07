; InfoCard 安装包（Inno Setup）
;
; 为什么不用 NSIS：单个 NSIS 安装包上限 2GB，而内置的 OCR 模型（~700MB）
; 加智能整理模型（1.45GB）已经超过这个数。Inno Setup 没有这个限制。
;
; 构建：
;   1) node node_modules\@tauri-apps\cli\tauri.js build --no-bundle
;   2) ISCC.exe installer\infocard.iss
; 产物：dist-installer\InfoCard_2.0.0_x64_setup.exe

#define AppName "InfoCard"
#define AppVer "2.0.0"
#define AppPublisher "InfoCard"
#define AppExe "infocard.exe"
#define SrcExe "..\src-tauri\target\release\infocard.exe"
#define SrcRes "..\src-tauri\resources"

[Setup]
AppId={{9F3C7E21-5D0B-4C8A-9F61-2B7E4D8A1C34}
AppName={#AppName}
AppVersion={#AppVer}
AppVerName={#AppName} {#AppVer}
AppPublisher={#AppPublisher}
DefaultDirName={code:GetDefaultDir}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=..\dist-installer
OutputBaseFilename=InfoCard_2.0.0_x64_setup
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=no
WizardStyle=modern
; 单语言安装包，不弹语言选择页
ShowLanguageDialog=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
UsePreviousAppDir=yes
CloseApplications=yes
RestartApplications=no
AllowNoIcons=yes
; 安装向导左栏 / 右上角换成 InfoCard 品牌图（由 scripts/make-wizard-images.ps1 生成）
WizardImageFile=wizard-large.bmp
WizardSmallImageFile=wizard-small.bmp

[Languages]
; 只有简体中文，安装向导不再询问语言
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: unchecked

[Files]
Source: "{#SrcExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SrcRes}\vlm\*"; DestDir: "{app}\vlm"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SrcRes}\textai\*"; DestDir: "{app}\textai"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\infocard-guide.html"; DestDir: "{app}"; Flags: ignoreversion
; 模型本身是不可压缩数据，单独关掉压缩，省掉十几分钟的 lzma 空转
Source: "{#SrcRes}\textai\models\*.gguf"; DestDir: "{app}\textai\models"; Flags: ignoreversion nocompression
Source: "{#SrcRes}\vlm\models\*.gguf"; DestDir: "{app}\vlm\models"; Flags: ignoreversion nocompression

[InstallDelete]
; 旧版 NSIS 留下的：旧卸载器、旧说明书、已下线的 PP-OCRv5 资源
Type: files; Name: "{app}\uninstall.exe"
Type: files; Name: "{app}\InfoCard-使用说明书.html"
Type: filesandordirs; Name: "{app}\ocr"

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{group}\使用说明"; Filename: "{app}\infocard-guide.html"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
; 完成页默认勾选「打开使用说明」，再启动主程序
Filename: "{app}\infocard-guide.html"; Description: "打开使用说明"; Flags: shellexec nowait postinstall skipifsilent
Filename: "{app}\{#AppExe}"; Description: "立即启动 {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: files; Name: "{app}\infocard-guide.html"

[Code]
{ 沿用旧版安装目录：数据就在安装目录下的 data\，换目录等于换数据目录 }
function GetDefaultDir(Param: String): String;
var
  V: String;
begin
  if RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{#AppName}',
                         'InstallLocation', V) and (V <> '') then
  begin
    if (Length(V) > 1) and (V[1] = '"') then
      V := Copy(V, 2, Length(V) - 2);
    if DirExists(V) then
    begin
      Result := V;
      Exit;
    end;
  end;
  Result := ExpandConstant('{sd}') + '\{#AppName}';
end;

function WebView2Installed: Boolean;
var
  Names: TArrayOfString;
  i: Integer;
begin
  Result := False;
  if RegGetSubkeyNames(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients', Names) then
    for i := 0 to GetArrayLength(Names) - 1 do
      if Names[i] = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' then
      begin
        Result := True;
        Exit;
      end;
end;

function InitializeSetup: Boolean;
begin
  Result := True;
  if not WebView2Installed then
    MsgBox('没有检测到 Microsoft Edge WebView2 运行时。' + #13#10 +
           'InfoCard 依赖它显示界面，请先安装（可从微软官网免费下载），否则程序无法启动。',
           mbInformation, MB_OK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    { 旧 NSIS 的卸载登记还挂在应用列表里，而 uninstall.exe 已被删掉，留着是条死链 }
    RegDeleteKeyIncludingSubkeys(HKLM, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{#AppName}');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{app}\data');
    if DirExists(DataDir) then
    begin
      if MsgBox('是否同时删除本地数据？' + #13#10 + #13#10 +
                '包括剪贴板历史、资料夹内容、信息卡片、设置和日志，删除后无法恢复。' + #13#10 +
                '选择「否」只卸载程序，数据保留在原目录。',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON1) = IDYES then
        DelTree(DataDir, True, True, True);
    end;
  end;
end;