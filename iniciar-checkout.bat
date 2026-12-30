@echo off
chcp 65001 >nul
title Checkout
cd /d "%~dp0"
rem Usa o Node que vem junto com o instalador (pasta runtime); sem ele, o Node instalado no Windows.
set "NODE=%~dp0runtime\node.exe"
if exist "%NODE%" goto rodar
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERRO] Node.js nao encontrado. Reinstale o Checkout pelo instalador ou instale o Node.js 24 LTS em https://nodejs.org.
  pause
  exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)"
if errorlevel 1 (
  echo [ERRO] E preciso o Node.js 24 ou superior. Versao atual:
  node -v
  pause
  exit /b 1
)
:rodar
"%NODE%" --disable-warning=ExperimentalWarning src\launcher.ts --servidor
if errorlevel 1 pause
