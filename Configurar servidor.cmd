@echo off
rem Configura este PC como SERVIDOR do Checkout (firewall, certificado do QZ, atalho, inicio automatico). Precisa do configurar-servidor.ps1 na mesma pasta.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0configurar-servidor.ps1" %*
