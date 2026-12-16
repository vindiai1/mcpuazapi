// Configuração lida SOMENTE de variáveis de ambiente. Nenhum segredo fica no código.

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Variável de ambiente obrigatória ausente: ${name}`);
  }
  return value.trim();
}

function optional(name, fallback) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

export function loadConfig() {
  const railwayDomain = optional('RAILWAY_PUBLIC_DOMAIN', '');
  const publicUrl = optional('PUBLIC_URL', railwayDomain ? `https://${railwayDomain}` : '');

  const authSecret = required('AUTH_SECRET');
  if (authSecret.length < 32) {
    throw new Error('AUTH_SECRET precisa ter pelo menos 32 caracteres (use um valor aleatório).');
  }
  const loginPassword = required('LOGIN_PASSWORD');
  if (loginPassword.length < 12) {
    throw new Error('LOGIN_PASSWORD precisa ter pelo menos 12 caracteres.');
  }

  if (!optional('UAZAPI_ADMIN_TOKEN', '') && !optional('UAZAPI_TOKEN', '')) {
    throw new Error('Defina UAZAPI_ADMIN_TOKEN (todas as instâncias) ou UAZAPI_TOKEN (token de uma instância).');
  }

  return {
    port: Number(optional('PORT', '8080')),
    publicUrl: publicUrl.replace(/\/+$/, ''),
    uazapiUrl: required('UAZAPI_URL').replace(/\/+$/, ''),
    // Use UAZAPI_ADMIN_TOKEN (descobre as instâncias sozinho) e/ou UAZAPI_TOKEN (uma instância só).
    uazapiAdminToken: optional('UAZAPI_ADMIN_TOKEN', ''),
    uazapiToken: optional('UAZAPI_TOKEN', ''),
    // Nomes das instâncias liberadas (separados por vírgula). Vazio = todas as do servidor.
    uazapiInstances: optional('UAZAPI_INSTANCES', '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean),
    loginPassword,
    authSecret,
    accessTokenTtl: Number(optional('ACCESS_TOKEN_TTL_SECONDS', String(60 * 60))), // 1h
    refreshTokenTtl: Number(optional('REFRESH_TOKEN_TTL_SECONDS', String(60 * 60 * 24 * 90))), // 90 dias
    // Lista opcional (separada por vírgula) de hosts permitidos como redirect_uri no OAuth.
    allowedRedirectHosts: optional('ALLOWED_REDIRECT_HOSTS', 'claude.ai,claude.com,localhost,127.0.0.1')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    // Monitoramento (webhook + sugestões com aprovação)
    monitorRules: optional('MONITOR_RULES', ''),
    webhookSecret: (() => {
      const v = optional('WEBHOOK_SECRET', '');
      if (v && v.length < 24) throw new Error('WEBHOOK_SECRET precisa ter pelo menos 24 caracteres.');
      return v;
    })(),
    debounceSeconds: Number(optional('DEBOUNCE_SECONDS', '150')),
    dataDir: optional('DATA_DIR', './data'),
    openrouterApiKey: optional('OPENROUTER_API_KEY', ''),
    openrouterBaseUrl: optional('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1'),
    // Management key do OpenRouter (Billing: Read Only), só para ler o saldo da conta (openrouter_credits).
    openrouterManagementKey: optional('OPENROUTER_MANAGEMENT_KEY', ''),
    // Id exato do modelo no OpenRouter; vazio = escolhe o DeepSeek 4.1 automaticamente.
    aiModel: optional('AI_MODEL', ''),
    aiInstructions: optional('AI_INSTRUCTIONS', ''),
    // Transcrição de áudios (OpenRouter, Whisper). Vazio = escolhe o Whisper turbo automaticamente.
    transcribeModel: optional('TRANSCRIBE_MODEL', ''),
    transcribeEnabled: optional('TRANSCRIBE_AUDIO', 'true').toLowerCase() !== 'false',
    // Leitura de imagens (OpenRouter, modelo com visão). Vazio = escolhe automaticamente.
    visionModel: optional('VISION_MODEL', ''),
    readImages: optional('READ_IMAGES', 'true').toLowerCase() !== 'false',
    // Repasse obrigatório entre grupos (ver src/relay.js)
    relayRules: optional('RELAY_RULES', ''),
    relaySenders: optional('RELAY_SENDERS', ''),
    // Frases extras que marcam uma mensagem como lista automática (ruído), separadas por "|"
    noisePatterns: optional('NOISE_PATTERNS', '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean),
    // Se "false", o servidor só lê (a ferramenta de envio fica desativada).
    allowSend: optional('ALLOW_SEND', 'true').toLowerCase() !== 'false',
    // Tamanho máximo (MB) de um arquivo mandado pelo link de upload do send_media.
    maxUploadMb: Number(optional('MAX_UPLOAD_MB', '100')),
    // Vigia de quedas das instâncias (precisa do admin token). "off" desliga.
    instanceWatch: optional('INSTANCE_WATCH', 'on'),
    instanceWatchSeconds: Number(optional('INSTANCE_WATCH_SECONDS', '60')),
    instanceWatchGraceSeconds: Number(optional('INSTANCE_WATCH_GRACE_SECONDS', '120')),
    // Aviso por WhatsApp quando uma instância cai: "instância que manda|número que recebe" (opcional).
    instanceAlertNotify: optional('INSTANCE_ALERT_NOTIFY', ''),
  };
}
