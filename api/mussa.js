/**
 * 🎨 API Vire do Mussaverso — POST/GET /api/mussa (Vercel Serverless + Fila Assíncrona ComfyUI)
 *
 * Fluxo assíncrono (suporta 60+ convidados sem timeout na Vercel e estritamente 1 por vez na GPU):
 *   - POST /api/mussa        -> Enfileira a selfie no ComfyUI (FIFO) e responde <2s com { status:'fila', jobId, posicao }
 *   - GET  /api/mussa?job=ID -> Consulta posição na fila ('fila'|'gerando') ou entrega a imagem ('pronto')
 *   - GET  /api/mussa        -> Healthcheck dos provedores + tamanho atual da fila
 *
 * Principal: Cloudflare Workers AI (CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN), resposta direta sem fila.
 * Fallback automático, nesta ordem: ComfyUI (COMFYUI_URL) e Hugging Face (HF_TOKEN).
 */

const MAX_FILA = 25;

// Personagens dos desenhos em img/*.svg, que aparecem como amigos do convidado
const MASCOTES = [
  'Mussa, a funny cartoon man with a thick black beard, plain solid red baseball cap turned sideways, yellow-framed dark sunglasses and a red t-shirt',
  'Malucao, a cute brown puppy with long floppy ears, yellow-framed dark sunglasses and a red collar with a round gold medal',
  'Mussa Mina, a cool cartoon girl with long dark hair, big yellow-and-red headphones, pink-framed dark sunglasses and a pink t-shirt',
  'Baby Mussa, a tiny cartoon baby with a red cap turned sideways, a bright blue pacifier in the mouth and a yellow t-shirt',
  'a friendly cartoon clown with a white face, round red nose, small black-and-yellow top hat, green and blue hair puffs and a purple suit'
];

const FIGURINOS = [
  'a plain red hoodie with a gold chain',
  'a red-and-black bomber jacket over a black t-shirt, with a gold chain',
  'a red-and-white varsity jacket over a white t-shirt',
  'a plain yellow hoodie with big red headphones resting around the neck',
  'a black hoodie with gold details and golden headphones resting around the neck'
];

const CENARIOS = [
  'a vibrant concert rap-battle stage with colorful spotlights, giant speakers and floating musical notes',
  'a bright wall painted with abstract colorful shapes at golden sunset, with stars and paint splashes',
  'a colorful streaming studio with glowing neon RGB lights, floating musical notes and trophies',
  'a stylized desert at sunset with golden skies, palm silhouettes and floating musical notes',
  'a festive birthday concert with red and gold balloons, flying confetti and disco beams',
  'a neon night street basketball court with cyan and magenta lights'
];

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// O modelo de desenho "esquece" pele e cabelo quando o estilo é forte, então a descrição
// feita pela IA de visão (descreverPessoa) reforça por escrito quem está na foto.
function montarPrompt(descricao) {
  const pessoa = descricao ? `The main person is ${descricao} ` : '';
  return (
    'Turn this photo into a Pixar-style 3D cartoon version of the same photo. ' +
    pessoa +
    "Keep the person's identity exactly: identical skin color, face shape, eyes, eyebrows, nose, lips, ears, age, gender, hairstyle and hair color (a bald head stays bald), same head angle and pose, so that family and friends recognize them immediately. " +
    'Always change the expression to a very happy face: a big joyful open smile showing the teeth, raised cheeks and bright cheerful eyes, even if the person is serious in the photo. ' +
    'Otherwise only the rendering changes, to a polished Pixar-style 3D cartoon with smooth stylized skin and slightly larger expressive eyes. ' +
    `Change the clothes to ${pick(FIGURINOS)}, with no badges, and the background to ${pick(CENARIOS)}. ` +
    `In the background there is one small 3D cartoon mascot: ${pick(MASCOTES)}. ` +
    (descricao ? `Remember, the main person is ${descricao} ` : '') +
    'The person is smiling happily. No text.'
  );
}

function comfyHeaders() {
  const h = {};
  if (process.env.COMFYUI_SECRET) h['X-Comfy-Secret'] = process.env.COMFYUI_SECRET;
  return h;
}

async function logUso(status, aparelho) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;
  try {
    const headers = { 'Content-Type': 'application/json', apikey: key, Prefer: 'return=minimal' };
    if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
    await fetch(`${url.replace(/\/$/, '')}/rest/v1/ia_geracoes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        status: String(status || 'ok').slice(0, 30),
        aparelho: String(aparelho || '').slice(0, 32)
      })
    });
  } catch (e) {}
}

/* ---------- COMFYUI: ENFILEIRAR (rápido, <2s) ---------- */
async function enfileirarComfyUI(buffer, mime, prompt) {
  const base = process.env.COMFYUI_URL.replace(/\/$/, '');
  const extra = comfyHeaders();

  // 1. Checa tamanho da fila atual (proteção anti-sobrecarga)
  const qResp = await fetch(`${base}/queue`, { headers: extra, signal: AbortSignal.timeout(5000) });
  if (!qResp.ok) throw new Error('comfy-queue-' + qResp.status);
  const qJson = await qResp.json();
  const running = (qJson.queue_running || []).length;
  const pending = (qJson.queue_pending || []).length;
  if (running + pending >= MAX_FILA) {
    const err = new Error('fila-cheia');
    err.code = 429;
    throw err;
  }

  // 2. Upload da selfie
  const fd = new FormData();
  const ext = mime === 'image/png' ? 'png' : 'jpg';
  const fname = `selfie_${Date.now()}_${Math.floor(Math.random() * 9999)}.${ext}`;
  fd.append('image', new Blob([buffer], { type: mime }), fname);

  const up = await fetch(`${base}/upload/image`, {
    method: 'POST',
    headers: extra,
    body: fd,
    signal: AbortSignal.timeout(8000)
  });
  if (!up.ok) throw new Error('comfy-upload-' + up.status);
  const { name: imgName } = await up.json();

  // 3. Enfileira o workflow (FIFO nativo — 1 por vez na GPU)
  const seed = Math.floor(Math.random() * 1000000000);
  const wf = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'flux-2-klein-4b-nvfp4.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b_fp8_mixed.safetensors', type: 'flux2' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' } },
    '4': { class_type: 'LoadImage', inputs: { image: imgName } },
    '5': { class_type: 'VAEEncode', inputs: { pixels: ['4', 0], vae: ['3', 0] } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '8': { class_type: 'ReferenceLatent', inputs: { conditioning: ['6', 0], latent: ['5', 0] } },
    '9': { class_type: 'ReferenceLatent', inputs: { conditioning: ['7', 0], latent: ['5', 0] } },
    '10': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '11': { class_type: 'Flux2Scheduler', inputs: { steps: 6, width: 1024, height: 1024 } },
    '12': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    '13': { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    '14': { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['8', 0], negative: ['9', 0], cfg: 1.0 } },
    '15': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['13', 0], guider: ['14', 0], sampler: ['12', 0], sigmas: ['11', 0], latent_image: ['10', 0] } },
    '16': { class_type: 'VAEDecode', inputs: { samples: ['15', 0], vae: ['3', 0] } },
    '17': { class_type: 'SaveImage', inputs: { images: ['16', 0], filename_prefix: 'mussaverso_web' } }
  };

  const pResp = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, extra),
    body: JSON.stringify({ prompt: wf, client_id: 'festa-lucas-vercel' }),
    signal: AbortSignal.timeout(8000)
  });
  if (!pResp.ok) throw new Error('comfy-prompt-' + pResp.status);
  const { prompt_id } = await pResp.json();

  const totalFila = running + pending + 1;
  const posicao = running === 0 && pending === 0 ? 0 : (pending + 1);
  return {
    ok: true,
    status: posicao === 0 ? 'gerando' : 'fila',
    jobId: prompt_id,
    posicao,
    totalFila,
    provedor: 'comfyui'
  };
}

/* ---------- COMFYUI: CONSULTAR STATUS DE UM JOB ---------- */
async function consultarJobComfyUI(jobId, aparelho) {
  const base = process.env.COMFYUI_URL.replace(/\/$/, '');
  const extra = comfyHeaders();

  // 1. Verifica se já terminou em /history/{jobId}
  const hResp = await fetch(`${base}/history/${encodeURIComponent(jobId)}`, {
    headers: extra,
    signal: AbortSignal.timeout(6000)
  });
  if (hResp.ok) {
    const hist = await hResp.json();
    const item = hist[jobId];
    if (item) {
      if (item.status && item.status.status_str === 'error') {
        await logUso('erro:comfyui', aparelho);
        return { ok: false, status: 'erro', erro: 'ia' };
      }
      const imgs = item.outputs && item.outputs['17'] && item.outputs['17'].images;
      if (imgs && imgs.length) {
        const im = imgs[0];
        const qs = new URLSearchParams({
          filename: im.filename,
          subfolder: im.subfolder || '',
          type: im.type || 'output'
        });
        const vResp = await fetch(`${base}/view?${qs.toString()}`, {
          headers: extra,
          signal: AbortSignal.timeout(12000)
        });
        if (!vResp.ok) return { ok: false, status: 'erro', erro: 'ia' };
        const ab = await vResp.arrayBuffer();
        await logUso('ok:comfyui', aparelho);
        return {
          ok: true,
          status: 'pronto',
          imagem: Buffer.from(ab).toString('base64'),
          mime: 'image/png',
          provedor: 'comfyui'
        };
      }
    }
  }

  // 2. Ainda em andamento: lê posição exata em /queue
  const qResp = await fetch(`${base}/queue`, { headers: extra, signal: AbortSignal.timeout(5000) });
  if (!qResp.ok) return { ok: true, status: 'fila', posicao: 1, totalFila: 1 };
  const qJson = await qResp.json();
  const running = qJson.queue_running || [];
  const pending = qJson.queue_pending || [];
  const totalFila = running.length + pending.length;

  // Em ComfyUI cada entrada da fila é um array [numero, prompt_id, ...]
  if (running.some(function (it) { return it && it[1] === jobId; })) {
    return { ok: true, status: 'gerando', posicao: 0, totalFila };
  }
  const idx = pending.findIndex(function (it) { return it && it[1] === jobId; });
  if (idx !== -1) {
    return { ok: true, status: 'fila', posicao: idx + 1, totalFila };
  }

  // Pequena janela de transição entre queue e history: aguarda próximo tick
  return { ok: true, status: 'gerando', posicao: 0, totalFila: Math.max(1, totalFila) };
}

/* ---------- PRINCIPAL: CLOUDFLARE WORKERS AI (FLUX.2 klein 4B) ---------- */
const PEDIDO_DESCRICAO =
  'You are briefing a cartoon artist. Look at the main person in this photo and describe only visible traits in one compact English sentence of at most 60 words, starting with "a": ' +
  'child, teen, adult or elderly, boy, girl, man or woman, apparent age, precise skin tone (e.g. deep brown, medium brown, olive tan, light beige), hair color, length, texture and style (or bald), ' +
  'eyebrows, face shape, nose, lips, freckles. Mention glasses or a beard only if the person has them, never mention what is absent. No expression, no clothing, no background, no name.';

async function descreverPessoa(imagemB64, mime) {
  try {
    const r = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/mistralai/mistral-small-3.1-24b-instruct`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: [
            { type: 'text', text: PEDIDO_DESCRICAO },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${imagemB64}` } }
          ] }],
          max_tokens: 160,
          temperature: 0.1
        }),
        signal: AbortSignal.timeout(5000)
      }
    );
    const j = await r.json();
    const texto = r.ok && j.result && typeof j.result.response === 'string' ? j.result.response : '';
    return texto.replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch (e) {
    return ''; // sem descrição o desenho ainda sai, só menos fiel
  }
}

async function gerarCloudflare(buffer, mime, prompt) {
  const fd = new FormData();
  fd.append('prompt', prompt);
  fd.append('width', '1024');
  fd.append('height', '1024');
  fd.append('input_image_0', new Blob([buffer], { type: mime }), 'selfie');

  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-2-klein-4b`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
      body: fd,
      signal: AbortSignal.timeout(16000)
    }
  );
  const j = await r.json().catch(function () { return {}; });
  const imagem = j.result && j.result.image;
  if (!r.ok || !imagem) {
    const codigo = j.errors && j.errors[0] && j.errors[0].code;
    console.error('cloudflare', r.status, codigo);
    // 4006 = cota diária gratuita esgotada (renova às 21h de Brasília)
    const cota = r.status === 429 || codigo === 4006;
    const bloqueada = codigo === 3030;
    const err = new Error(cota ? 'cota-ia' : bloqueada ? 'bloqueada' : 'cloudflare-' + r.status);
    err.code = cota ? 429 : bloqueada ? 422 : 502;
    throw err;
  }
  return { ok: true, status: 'pronto', imagem, mime: 'image/jpeg', provedor: 'cloudflare' };
}

/* ---------- FALLBACK: HUGGING FACE (FLUX.1-Kontext-dev) ---------- */
async function gerarHuggingFace(imagemB64, mime, prompt) {
  const token = process.env.HF_TOKEN;
  const model = process.env.HF_MODEL || 'black-forest-labs/FLUX.1-Kontext-dev';
  const dataUri = `data:${mime};base64,${imagemB64}`;

  const tentativas = [
    {
      url: 'https://router.huggingface.co/fal-ai/fal-ai/flux-kontext/dev',
      body: { prompt: prompt, image_url: dataUri, num_inference_steps: 24, output_format: 'png' }
    },
    {
      url: `https://router.huggingface.co/hf-inference/models/${model}`,
      body: { inputs: prompt, parameters: { image: imagemB64 } }
    }
  ];

  let ultimoErro = 'hf-erro';
  for (const t of tentativas) {
    const r = await fetch(t.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'image/png, application/json'
      },
      body: JSON.stringify(t.body),
      signal: AbortSignal.timeout(48000)
    });
    if (r.status === 402 || r.status === 429) {
      const err = new Error('cota-ia');
      err.code = 429;
      throw err;
    }
    const ct = r.headers.get('content-type') || '';
    if (r.ok && ct.startsWith('image/')) {
      const ab = await r.arrayBuffer();
      return { ok: true, status: 'pronto', imagem: Buffer.from(ab).toString('base64'), mime: ct.split(';')[0], provedor: 'huggingface' };
    }
    if (r.ok && ct.includes('application/json')) {
      const j = await r.json();
      const imgUrl = (j.images && j.images[0] && j.images[0].url) || j.image_url;
      if (imgUrl) {
        const dl = await fetch(imgUrl, { signal: AbortSignal.timeout(15000) });
        if (dl.ok) {
          const ab = await dl.arrayBuffer();
          return { ok: true, status: 'pronto', imagem: Buffer.from(ab).toString('base64'), mime: dl.headers.get('content-type') || 'image/png', provedor: 'huggingface' };
        }
      }
    }
    ultimoErro = 'hf-' + r.status;
  }
  throw new Error(ultimoErro);
}

module.exports = async function handler(req, res) {
  const temCF = Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN);
  const temComfy = Boolean(process.env.COMFYUI_URL);
  const temHF = Boolean(process.env.HF_TOKEN);

  if (req.method === 'GET') {
    const jobId = String((req.query && req.query.job) || '').trim();
    if (jobId) {
      if (!temComfy) return res.status(503).json({ ok: false, erro: 'sem-chave' });
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(jobId)) {
        return res.status(400).json({ ok: false, erro: 'job-invalido' });
      }
      try {
        const aparelho = String((req.query && req.query.aparelho) || '');
        const st = await consultarJobComfyUI(jobId, aparelho);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json(st);
      } catch (e) {
        return res.status(502).json({ ok: false, erro: 'ia' });
      }
    }

    return res.status(200).json({
      ok: true,
      servico: 'vire-do-mussaverso-lucas',
      filaAssincrona: temComfy,
      maxFila: MAX_FILA,
      provedores: { cloudflare: temCF, comfyui: temComfy, huggingface: temHF },
      supabaseConfigurado: Boolean(process.env.SUPABASE_URL && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY))
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, erro: 'metodo-nao-permitido' });
  }

  if (!temCF && !temComfy && !temHF) {
    return res.status(503).json({ ok: false, erro: 'sem-chave' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const imagem = String(body.imagem || '');
    const mime = String(body.mime || 'image/jpeg');
    const aparelho = String(body.aparelho || '');

    if (!imagem || imagem.length > 6000000 || !/^image\/(jpeg|png|webp)$/.test(mime)) {
      return res.status(400).json({ ok: false, erro: 'foto-invalida' });
    }

    const buffer = Buffer.from(imagem, 'base64');
    const prompt = montarPrompt();

    let erroCF = null;
    if (temCF) {
      try {
        // O filtro do Cloudflare recusa desenhos inocentes às vezes; outro prompt sorteado costuma passar
        const descricao = await descreverPessoa(imagem, mime);
        let cfRes;
        for (let i = 1; !cfRes; i++) {
          try {
            cfRes = await gerarCloudflare(buffer, mime, montarPrompt(descricao));
          } catch (e) {
            if (e.message !== 'bloqueada' || i === 3) throw e;
          }
        }
        await logUso('ok:cloudflare', aparelho);
        return res.status(200).json(cfRes);
      } catch (e) {
        erroCF = e;
        await logUso('erro:cloudflare', aparelho);
        if (!temComfy && !temHF) throw e;
      }
    }

    if (temComfy) {
      try {
        const enq = await enfileirarComfyUI(buffer, mime, prompt);
        return res.status(202).json(enq);
      } catch (e) {
        if (e && e.message === 'fila-cheia') {
          await logUso('fila-cheia', aparelho);
          return res.status(429).json({ ok: false, erro: 'fila-cheia' });
        }
        if (!temHF) {
          await logUso('erro:comfyui', aparelho);
          if (erroCF) throw erroCF;
          return res.status(502).json({ ok: false, erro: 'ia' });
        }
      }
    }

    if (temHF) {
      const hfRes = await gerarHuggingFace(imagem, mime, prompt);
      await logUso('ok:huggingface', aparelho);
      return res.status(200).json(hfRes);
    }

    return res.status(502).json({ ok: false, erro: 'ia' });
  } catch (err) {
    const code = (err && Number.isInteger(err.code) && err.code >= 400 && err.code < 600) ? err.code : 500;
    const msg = (err && (err.message === 'cota-ia' || err.message === 'bloqueada')) ? err.message : 'ia';
    return res.status(code).json({ ok: false, erro: msg });
  }
};
