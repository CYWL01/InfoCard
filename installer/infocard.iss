; InfoCard 安装包（Inno Setup）
;
; 三种形态：
;   完整版：内置 OCR 模型 + 运行时（CPU/Vulkan/CUDA）+ 翻译模型（约 2.6 GB，超出 GitHub Release 单文件 2 GiB 上限）
;   轻量版（/DLite=1）：只内置 OCR 模型 + 运行时（CPU/Vulkan/CUDA）（约 1.1 GB），翻译模型由用户后补
;   极简版（/DMinimal=1）：仅本体 + 使用说明，不含任何模型与推理运行时（约几十 MB）；
;               OCR / 翻译模型由用户在「设置 → 模型 → 下载与管理模型」补齐，或手动放 vlm.zip / textai.zip
;
; 构建（推荐直接 npm run installer，会自动构建主程序与提权热键助手并注册计划任务）：
;   1) node node_modules\@tauri-apps\cli\tauri.js build --no-bundle
;   2) 在 src-tauri 目录执行 cargo build --release --bin infocard-hotkey（产出 infocard-hotkey.exe）
;   3) ISCC.exe /DMinimal=1 /DAppVer=2.2.0 installer\infocard.iss
; 版本号由 scripts/inno.mjs 从 package.json 读出后以 /DAppVer 传入，这里只是兜底默认值。
; 产物：dist-installer\InfoCard_<版本>_x64_setup[_lite|_minimal].exe

#define AppName "InfoCard"
#ifndef AppVer
  #define AppVer "2.2.0"
#endif
#define AppPublisher "InfoCard"
#define AppExe "infocard.exe"
#define SrcExe "..\src-tauri\target\release\infocard.exe"
; 提权热键助手：计划任务随登录以最高权限启动，负责管理员前台窗口下的 Win 组合快捷键
#define SrcHelper "..\src-tauri\target\release\infocard-hotkey.exe"
#define SrcRes "..\src-tauri\resources"

#ifdef MINIMAL
  #define OutBase "InfoCard_" + AppVer + "_x64_setup_minimal"
#elif defined(LITE)
  #define OutBase "InfoCard_" + AppVer + "_x64_setup_lite"
#else
  #define OutBase "InfoCard_" + AppVer + "_x64_setup"
#endif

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
OutputBaseFilename={#OutBase}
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
; force：检测到占用待更新文件的进程时直接强制结束，不再先优雅等待、
; 也不会卡在"正在关闭应用程序"后弹出"选择操作"询问框。sidecar(llama-server)
; 这类无窗口子进程不会响应关闭消息，必须强制终止。
CloseApplications=force
RestartApplications=no
AllowNoIcons=yes
; 安装向导左栏 / 右上角换成 InfoCard 品牌图（由 scripts/make-wizard-images.ps1 生成）
WizardImageFile=wizard-large.bmp
WizardSmallImageFile=wizard-small.bmp

[Languages]
; 只有简体中文，安装向导不再询问语言
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Files]
Source: "{#SrcExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SrcHelper}"; DestDir: "{app}"; Flags: ignoreversion
#ifndef MINIMAL
Source: "{#SrcRes}\vlm\*"; DestDir: "{app}\vlm"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
#ifndef LITE
; 轻量版不含翻译模型（1.49 GB），装了也放不下 GitHub Release 的 2 GiB 单文件上限
Source: "{#SrcRes}\textai\*"; DestDir: "{app}\textai"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
#endif
; 模型本身是不可压缩数据，单独关掉压缩，省掉十几分钟的 lzma 空转
; skipifsourcedoesntexist：允许在没有模型的情况下出「最小包」（npm run installer 的
; --allow-missing-models 已显式确认过），否则 ISCC 会因通配符匹配不到文件直接报错
#ifndef LITE
Source: "{#SrcRes}\textai\models\*.gguf"; DestDir: "{app}\textai\models"; Flags: ignoreversion nocompression skipifsourcedoesntexist
#endif
Source: "{#SrcRes}\vlm\models\*.gguf"; DestDir: "{app}\vlm\models"; Flags: ignoreversion nocompression skipifsourcedoesntexist
#endif
Source: "..\infocard-guide.html"; DestDir: "{app}"; Flags: ignoreversion
; 说明书自带资源：品牌字体与站点图标，放在 {app}\ 下就能被 infocard-guide.html 的相对路径找到
; （guide-assets 里保持站点的目录层级：assets\fonts\*.woff2 与根目录的图标）
Source: "guide-assets\assets\fonts\*.woff2"; DestDir: "{app}\assets\fonts"; Flags: ignoreversion
Source: "guide-assets\icon-infocard.svg"; DestDir: "{app}"; Flags: ignoreversion
Source: "guide-assets\favicon.ico"; DestDir: "{app}"; Flags: ignoreversion

[InstallDelete]
; 旧版 NSIS 留下的：旧卸载器、旧说明书、已下线的 PP-OCRv5 资源
Type: files; Name: "{app}\uninstall.exe"
Type: files; Name: "{app}\InfoCard-使用说明书.html"
Type: filesandordirs; Name: "{app}\ocr"
; 开始菜单大扫除：历史版本在开始菜单里留过「InfoCard」文件夹 + 零散的 InfoCard.lnk，
; 重复安装后会出现好几个入口。这里先整组清掉，再由 [Icons] 重建下面这三项，保证只有一份：
;   启动程序 / 卸载 / 使用说明
Type: filesandordirs; Name: "{group}"
Type: files; Name: "{commonprograms}\InfoCard.lnk"
Type: files; Name: "{commonprograms}\InfoCard 2.0.lnk"

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{group}\使用说明"; Filename: "{app}\infocard-guide.html"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"

[Run]
; 完成页三个复选框默认全部勾选：打开使用说明 / 立即启动 / 创建桌面快捷方式
Filename: "{app}\infocard-guide.html"; Description: "打开使用说明"; Flags: shellexec nowait postinstall skipifsilent
Filename: "{app}\{#AppExe}"; Description: "立即启动 {#AppName}"; Flags: nowait postinstall skipifsilent
; 勾选时由 Code 函数创建桌面快捷方式；占位命令静默退出，不启动程序
Filename: "{code:MakeDesktopLink}"; Parameters: "/c exit"; Description: "创建桌面快捷方式"; Flags: postinstall nowait runhidden skipifsilent skipifdoesntexist

[UninstallDelete]
; 程序文件与说明书
Type: files; Name: "{app}\infocard-guide.html"
; 说明书自带的字体与图标（只在安装目录内使用，卸载一并清掉）
Type: filesandordirs; Name: "{app}\assets"
Type: files; Name: "{app}\icon-infocard.svg"
Type: files; Name: "{app}\favicon.ico"
; 运行时在安装目录内生成的数据 / 缓存 / 日志 / WebView 配置（不在安装清单里，需递归清掉）
Type: filesandordirs; Name: "{app}\data"
Type: filesandordirs; Name: "{app}\vlm"
Type: filesandordirs; Name: "{app}\textai"
; 更早版本遗留在 AppData / LocalAppData 的目录（新 release 不写这里，仅清历史残留）
Type: filesandordirs; Name: "{userappdata}\com.infocard.desktop"
Type: filesandordirs; Name: "{localappdata}\com.infocard.desktop"
; 旧 NSIS 卸载器、旧说明书、已下线的 ocr 目录（对称 [InstallDelete]）
Type: files; Name: "{app}\uninstall.exe"
Type: files; Name: "{app}\InfoCard-使用说明书.html"
Type: filesandordirs; Name: "{app}\ocr"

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

{ 完成页「创建桌面快捷方式」复选框勾选时调用：只在 lnk 不存在时创建，
  覆盖安装不重建，桌面图标位置才不会变。返回静默退出的占位命令路径。 }
function MakeDesktopLink(Param: String): String;
var
  Lnk: String;
begin
  Lnk := ExpandConstant('{autodesktop}\{#AppName}.lnk');
  if not FileExists(Lnk) then
    CreateShellLink(
      Lnk,
      '{#AppName}',
      ExpandConstant('{app}\{#AppExe}'),
      '',
      ExpandConstant('{app}'),
      ExpandConstant('{app}\{#AppExe}'),
      0,
      SW_SHOWNORMAL);
  Result := ExpandConstant('{sys}\cmd.exe');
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

{ 安装一开始就结束旧实例及其整棵进程树：/T 连带结束 sidecar(llama-server)。
  旧版本退出时可能残留无窗口的孤儿 sidecar，Restart Manager 未必枚举到，
  这里按进程名兜底强杀，避免覆盖安装时文件被占用、卡在"正在关闭应用程序"。 }
procedure KillOldInstances;
var
  RC: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM infocard.exe', '',
       SW_HIDE, ewWaitUntilTerminated, RC);
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM llama-server.exe', '',
       SW_HIDE, ewWaitUntilTerminated, RC);
  { 提权热键助手也先结束，避免覆盖安装时文件被占用 }
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM infocard-hotkey.exe', '',
       SW_HIDE, ewWaitUntilTerminated, RC);
end;

function InitializeSetup: Boolean;
begin
  Result := True;
  KillOldInstances;
  if not WebView2Installed then
    MsgBox('没有检测到 Microsoft Edge WebView2 运行时。' + #13#10 +
           'InfoCard 依赖它显示界面，请先安装（可从微软官网免费下载），否则程序无法启动。',
           mbInformation, MB_OK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  RC: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    { 注册提权热键助手计划任务：登录时自动以最高权限启动，不弹 UAC。
      任务创建失败也不影响安装，主程序会自动回退普通钩子。 }
    Exec(ExpandConstant('{sys}\schtasks.exe'),
         '/Create /TN "InfoCardHotkey" /TR "\"' + ExpandConstant('{app}\infocard-hotkey.exe') + '\"" /SC ONLOGON /RL HIGHEST /F',
         '', SW_HIDE, ewWaitUntilTerminated, RC);
    Exec(ExpandConstant('{sys}\schtasks.exe'),
         '/Run /TN "InfoCardHotkey"', '', SW_HIDE, ewWaitUntilTerminated, RC);
    { 旧 NSIS 的卸载登记还挂在应用列表里，而 uninstall.exe 已被删掉，留着是条死链 }
    RegDeleteKeyIncludingSubkeys(HKLM, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{#AppName}');
#ifdef MINIMAL
    { 极简版：只含本体，说明怎么补 OCR / 翻译模型，避免误以为功能坏了 }
    MsgBox('这是极简版安装包，只含软件本体与使用说明，没有内置 OCR 模型 / 推理运行时和翻译模型。' + #13#10 + #13#10 +
           '补齐办法（任选其一）：' + #13#10 +
           '1) 打开「设置 → 模型 → 下载与管理模型」，在「OCR 模型」里下载默认版（含运行时，约 1.47 GB），文本模型按档位下载；' + #13#10 +
           '2) 把 vlm.zip 解压到安装目录形成 vlm\、把 textai.zip 解压形成 textai\（需重启应用）；' + #13#10 +
           '3) 覆盖安装轻量版 / 完整版。' + #13#10 + #13#10 +
           '若本机之前装过轻量版 / 完整版、安装目录里已有 vlm\ 与 textai\，直接使用即可。',
           mbInformation, MB_OK);
#else
#ifdef LITE
    { 轻量版：告诉用户翻译模型怎么补，避免以为功能坏了 }
    MsgBox('这是轻量版安装包，内置了文字识别所需的小模型，但没有内置 1.49 GB 的翻译模型。' + #13#10 + #13#10 +
           '要用翻译和智能整理，两种办法任选其一：' + #13#10 +
           '1) 打开「设置 → 模型」，点一下下载（联网，走国内镜像，可断点续传）；' + #13#10 +
           '2) 下载 textai.zip，解压到安装目录，形成 textai\models\MiniCPM5-2B-Q4_K_M.gguf。',
           mbInformation, MB_OK);
#endif
#endif
  end;
end;

{ 读取安装目录 data\custom-root.txt 里记录的自定义数据目录绝对路径；没有则返回空串 }
function ReadCustomDataRoot(): String;
var
  ptrFile: String;
  content: AnsiString;
begin
  Result := '';
  ptrFile := ExpandConstant('{app}\data\custom-root.txt');
  if not FileExists(ptrFile) then Exit;
  if LoadStringFromFile(ptrFile, content) then
    Result := Trim(String(content));
end;

{ 安全校验：必须是本地盘符绝对路径，且不是盘符根目录，避免误删 }
function IsSafeAbsDir(const p: String): Boolean;
begin
  Result := False;
  if Length(p) < 3 then Exit;
  if not ((p[2] = ':') and (p[3] = '\')) then Exit;
  if (UpperCase(Copy(p, 1, 2)) + ':\') = p then Exit;
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
  CustomRoot: String;
  DesktopLnk: String;
  RC: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    { 移除提权热键助手：先删计划任务，再结束进程 }
    Exec(ExpandConstant('{sys}\schtasks.exe'),
         '/Delete /TN "InfoCardHotkey" /F', '', SW_HIDE, ewWaitUntilTerminated, RC);
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM infocard-hotkey.exe', '',
         SW_HIDE, ewWaitUntilTerminated, RC);
    { 桌面快捷方式在覆盖安装时被跳过创建，这次安装的日志里没有它，
      卸载时要自己收掉，否则会留下一个指向已删除程序的死链 }
    DesktopLnk := ExpandConstant('{autodesktop}\{#AppName}.lnk');
    if FileExists(DesktopLnk) then
      DeleteFile(DesktopLnk);

    { 移除开机自启注册表值（HKCU Run\InfoCard）；值不存在也不报错 }
    RegDeleteValue(HKEY_CURRENT_USER,
      'Software\Microsoft\Windows\CurrentVersion\Run', 'InfoCard');

    // 清理用户在设置里改到其它盘/目录的自定义数据目录（此时安装目录 data 还在，能读到指针）
    CustomRoot := ReadCustomDataRoot();
    if IsSafeAbsDir(CustomRoot) and DirExists(CustomRoot) then
      DelTree(CustomRoot, True, True, True);
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    { 彻底卸载：连本地数据一并清掉，不留残留（剪贴板历史、资料夹、卡片、设置、日志、WebView 缓存） }
    DataDir := ExpandConstant('{app}\data');
    if DirExists(DataDir) then
      DelTree(DataDir, True, True, True);
  end;
end;
