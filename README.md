# Checkout

Sistema de conferência, etiquetas e notas fiscais de pedidos de marketplaces (Mercado Livre, Shopee, TikTok Shop, Amazon e Shein).

Node 24 (TypeScript direto, sem compilação) e SQLite. O navegador é a interface.

## Usar

1. `npm install`
2. Copie `.env.example` para `.env` e ajuste.
3. `npm start` e abra `http://localhost:3000`.

Começa no modo de demonstração, com dados fictícios. Os usuários de demonstração estão em `src/seed.ts`: troque as senhas antes de usar de verdade.

Testes: `npm test`.

## Dados

Este repositório contém só o código. Nomes de lojas, CNPJs, chaves e códigos nos testes e exemplos são fictícios.
Banco, tokens, certificados, notas e configurações ficam fora da pasta do projeto e nunca devem ser enviados para cá.
