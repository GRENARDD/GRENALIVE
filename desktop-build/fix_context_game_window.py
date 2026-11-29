#!/usr/bin/env python3
"""Route the Chat en Contexto popup through a native, isolated Electron window."""
from pathlib import Path
import sys

root=Path(sys.argv[1]).resolve()
main=root/'desktop'/'main.cjs'
if not main.is_file():
    raise RuntimeError('No se encontró desktop/main.cjs dentro del kit de GREÑA.')
source=main.read_text(encoding='utf-8')
marker='GRENA_CONTEXT_GAME_NATIVE_WINDOW_V1'
if marker in source:
    print('Native Chat en Contexto window already enabled')
    raise SystemExit(0)
if 'mainWindow' not in source or 'ADDRESS' not in source or 'BrowserWindow' not in source:
    raise RuntimeError('La estructura de Electron cambió; no se aplicará un parche inseguro.')

source += r"""

// GRENA_CONTEXT_GAME_NATIVE_WINDOW_V1
// Electron intercepts window.open and creates the game as a real native child window.
// This avoids Chromium popup blocking without navigating away from the GREÑA dashboard.
{
  const {BrowserWindow}=require('electron');
  const attachContextGameWindow=()=>{
    if(!mainWindow||mainWindow.isDestroyed()||!mainWindow.webContents)return false;
    if(mainWindow.webContents.__grenaContextWindowHandler)return true;
    mainWindow.webContents.__grenaContextWindowHandler=true;
    mainWindow.webContents.setWindowOpenHandler(({url})=>{
      let target,base;
      try{target=new URL(url);base=new URL(ADDRESS)}catch{return {action:'deny'}}
      if(target.origin!==base.origin||target.pathname!=='/chat-en-contexto.html')
        return {action:'allow'};
      const gameWindow=new BrowserWindow({
        width:1280,height:900,minWidth:900,minHeight:620,
        parent:mainWindow,show:false,autoHideMenuBar:true,
        backgroundColor:'#090b10',
        title:'GREÑA Live · Chat en Contexto',
        webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}
      });
      gameWindow.once('ready-to-show',()=>{if(!gameWindow.isDestroyed())gameWindow.show()});
      gameWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
      gameWindow.webContents.on('will-navigate',(event,navigationUrl)=>{
        let next;
        try{next=new URL(navigationUrl)}catch{event.preventDefault();return}
        if(next.origin!==base.origin){event.preventDefault()}
      });
      gameWindow.loadURL(target.href).catch(error=>{
        logStartup?.('CHAT EN CONTEXTO WINDOW ERROR',String(error?.message||error));
        if(!gameWindow.isDestroyed())gameWindow.close();
      });
      return {action:'deny'};
    });
    return true;
  };
  app.whenReady().then(()=>{
    if(attachContextGameWindow())return;
    const retry=setInterval(()=>{if(attachContextGameWindow())clearInterval(retry)},200);
    retry.unref?.();
  });
}
"""
main.write_text(source,encoding='utf-8')
print('GREÑA Desktop: Chat en Contexto opens in a native Electron window.')
