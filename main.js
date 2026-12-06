const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');

let mediaProc = null;
let mediaBuffer = '';
let pendingQueue = [];

function runMacSpotify(cmd) {
  return new Promise((resolve) => {
    let action = '';
    if (cmd === 'toggle') action = 'playpause\n';
    else if (cmd === 'pause') action = 'pause\n';
    else if (cmd === 'next') action = 'next track\n';
    else if (cmd === 'prev') action = 'previous track\n';

    const script = `
if application "Spotify" is running then
  tell application "Spotify"
    ${action}set st to player state as string
    if st is "stopped" then return "STOPPED"
    set t to name of current track
    set a to artist of current track
    set al to album of current track
    set p to round (player position)
    set d to round ((duration of current track) / 1000)
    return st & "||" & t & "||" & a & "||" & al & "||" & p & "||" & d
  end tell
else
  return "NOT_RUNNING"
end if`;
    execFile('osascript', ['-e', script], (err, stdout) => {
      if (err) return resolve({ active: false });
      const out = (stdout || '').trim();
      if (!out || out === 'NOT_RUNNING' || out === 'STOPPED') return resolve({ active: false });
      const [st, title, artist, album, posStr, durStr] = out.split('||');
      resolve({
        active: true,
        title: title || '',
        artist: artist || '',
        album: album || '',
        playing: st === 'playing',
        posSec: parseInt(posStr, 10) || 0,
        durSec: parseInt(durStr, 10) || 0,
        thumb: ''
      });
    });
  });
}

const PS_SMTC_SCRIPT = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
[void][Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
$asTaskBool = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function AwaitOp($op, $type) {
  $t = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  return $t.Result
}

$mgr = AwaitOp ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$lastThumbKey = ''
$lastThumbB64 = ''

function Get-SpotifySession {
  $sessions = $mgr.GetSessions()
  foreach ($s in $sessions) {
    if ($s.SourceAppUserModelId -match 'spotify') { return $s }
  }
  return $null
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $cmd = $line.Trim()
  try {
    $s = Get-SpotifySession
    if ($null -eq $s) {
      Write-Output '{"active":false}'
      continue
    }
    if ($cmd -eq 'toggle') {
      [void](AwaitOp ($s.TryTogglePlayPauseAsync()) ([bool]))
    } elseif ($cmd -eq 'pause') {
      [void](AwaitOp ($s.TryPauseAsync()) ([bool]))
    } elseif ($cmd -eq 'next') {
      [void](AwaitOp ($s.TrySkipNextAsync()) ([bool]))
    } elseif ($cmd -eq 'prev') {
      [void](AwaitOp ($s.TrySkipPreviousAsync()) ([bool]))
    }
    $props = AwaitOp ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $pb = $s.GetPlaybackInfo()
    $tl = $s.GetTimelineProperties()
    $playing = ($pb.PlaybackStatus.ToString() -eq 'Playing')
    $title = if ($props.Title) { $props.Title } else { '' }
    $artist = if ($props.Artist) { $props.Artist } else { '' }
    $album = if ($props.AlbumTitle) { $props.AlbumTitle } else { '' }
    $posSec = 0
    if ($tl -and $tl.Position) {
      $pos = $tl.Position.TotalSeconds
      if ($playing -and $tl.LastUpdatedTime) {
        $elapsed = ([DateTimeOffset]::UtcNow - $tl.LastUpdatedTime.ToUniversalTime()).TotalSeconds
        if ($elapsed -gt 0 -and $elapsed -lt 3600) { $pos += $elapsed }
      }
      $posSec = [math]::Max(0, [int][math]::Floor($pos))
    }
    $durSec = if ($tl -and $tl.EndTime) { [math]::Max(0, [int][math]::Floor($tl.EndTime.TotalSeconds)) } else { 0 }
    $thumbKey = $title + '|' + $artist
    if ($thumbKey -ne $lastThumbKey) {
      $lastThumbKey = $thumbKey
      $lastThumbB64 = ''
      if ($null -ne $props.Thumbnail) {
        try {
          $stream = AwaitOp ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
          $size = [uint32]$stream.Size
          if ($size -gt 0 -and $size -lt 2000000) {
            $reader = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0))
            [void](AwaitOp ($reader.LoadAsync($size)) ([uint32]))
            $bytes = New-Object byte[] $size
            $reader.ReadBytes($bytes)
            $lastThumbB64 = 'data:image/png;base64,' + [Convert]::ToBase64String($bytes)
            $reader.Dispose()
          }
          $stream.Dispose()
        } catch {}
      }
    }
    $obj = @{
      active = $true
      title = $title
      artist = $artist
      album = $album
      playing = $playing
      posSec = $posSec
      durSec = $durSec
      thumb = $lastThumbB64
    }
    Write-Output ($obj | ConvertTo-Json -Compress)
  } catch {
    Write-Output '{"active":false}'
  }
}
`;

function ensureMediaWorker() {
  if (mediaProc && !mediaProc.killed) return mediaProc;
  const b64 = Buffer.from(PS_SMTC_SCRIPT, 'utf16le').toString('base64');
  mediaProc = spawn('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-WindowStyle', 'Hidden',
    '-EncodedCommand', b64
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });

  mediaProc.stdout.on('data', (chunk) => {
    mediaBuffer += chunk.toString('utf8');
    let nl;
    while ((nl = mediaBuffer.indexOf('\n')) !== -1) {
      const line = mediaBuffer.slice(0, nl).trim();
      mediaBuffer = mediaBuffer.slice(nl + 1);
      const resolve = pendingQueue.shift();
      if (resolve) {
        try { resolve(JSON.parse(line)); }
        catch { resolve({ active: false }); }
      }
    }
  });

  mediaProc.on('exit', () => {
    mediaProc = null;
    while (pendingQueue.length) {
      const resolve = pendingQueue.shift();
      resolve({ active: false });
    }
  });

  return mediaProc;
}

function sendMediaCommand(cmd) {
  if (process.platform === 'darwin') {
    return runMacSpotify(cmd);
  }
  if (process.platform !== 'win32') {
    return Promise.resolve({ active: false });
  }
  return new Promise((resolve) => {
    try {
      const proc = ensureMediaWorker();
      pendingQueue.push(resolve);
      proc.stdin.write(cmd + '\n');
    } catch {
      resolve({ active: false });
    }
  });
}

ipcMain.handle('media:poll', () => sendMediaCommand('poll'));
ipcMain.handle('media:control', (_e, cmd) => {
  if (cmd === 'toggle' || cmd === 'pause' || cmd === 'next' || cmd === 'prev') {
    return sendMediaCommand(cmd);
  }
  return { active: false };
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: 'Altitude™',
    backgroundColor: '#000000',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });

  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (mediaProc && !mediaProc.killed) {
    try { mediaProc.kill(); } catch {}
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
