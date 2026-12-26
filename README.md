# Eternity Arcana IA (`app.eternityarcana.com`) 🌿

Plataforma unificada, verde e branca, ultra-simples de usar (pensada para pessoas totalmente leigas), combinando **WhatsApp Grátis (QR Code Baileys nativo ou Meta Cloud API Grátis até 1.000/mês)** + **IA Groq LPU + Whisper** + **Motor n8n** + **Avatar Guia Clara**.

## Funcionalidades em 1 Sistema Único
1. **Clara — Avatar Guia Simpática:** acompanha o usuário no cadastro, passo a passo no topo e chat de ajuda flutuante em português simples.
2. **Conexão WhatsApp 100% Grátis para Poucos Clientes:**
   - **Modo 1 (QR Code nativo Baileys):** escaneia igual ao WhatsApp Web, zero mensalidade e zero cadastro na Meta.
   - **Modo 2 (API Oficial Meta Cloud):** plano gratuito da Meta (até 1.000 conversas de serviço/mês) com webhook pronto.
3. **Atendente IA 24h (Groq):** modelos prontos por nicho em 1 clique + simulador ao vivo.
4. **Secretária de Áudios (Groq Whisper):** transcreve áudios enviados por clientes no WhatsApp e responde automaticamente (testável no microfone do simulador).
5. **Agenda & Lembretes Automáticos:** detecta agendamentos na conversa e envia lembretes no WhatsApp.
6. **Recuperador de Pix / Carrinho Abandonado + Motor n8n:** webhook pronto para Kiwify, Hotmart, Kirvano, Shopify + disparo manual/agendado + eventos em tempo real enviados ao n8n na VPS.

## Como Rodar Localmente
```bash
npm install
# Configure GROQ_API_KEY no arquivo .env
npm start
```
