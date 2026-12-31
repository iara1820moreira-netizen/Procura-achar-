import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
};
const PADROES = [
  ['CPF', /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g],
  ['CNPJ', /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g],
  ['e-mail', /[\w.+-]+@[\w-]+\.[\w.]+/g],
  ['telefone', /(\+?55\s?)?\(?\b\d{2}\)?[\s-]?9?\d{4}[\s-]?\d{4}\b/g],
  ['CEP', /\b\d{5}-\d{3}\b/g],
  ['endereço', /\b(rua|avenida|av\.|travessa|alameda)\s+[^,.;]{3,40},?\s*(n[º°.]?\s*)?\d+/gi],
];
const ocultar = (t) => PADROES.reduce((s, p) => s.replace(p[1], '[oculto]'), String(t || ''));
const bloqueado = (q) => ocultar(q) !== q || /\d{9,}/.test(q.replace(/[\s.\-()\/]/g, '')) || /\b(senha|cpf|rg|cart[ãa]o|endere[çc]o)\b/i.test(q);
const REDES = ['instagram.com', 'facebook.com', 'linkedin.com', 'x.com', 'tiktok.com', 'reddit.com', 'threads.net'];
const env = (n) => {
  const v = Deno.env.get(n);
  if (!v) throw new Error('falta configurar o segredo ' + n);
  return v;
};
async function api(url, opcoes) {
  const r = await fetch(url, { ...opcoes, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('a API externa respondeu com o código ' + r.status);
  return r.json();
}
async function tavily(q, dominios) {
  const d = await api('https://api.tavily.com/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env('TAVILY_API_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '"' + q + '"', max_results: 10, search_depth: 'basic', include_domains: dominios }),
  });
  return d.results.map((x) => ({ titulo: x.title, url: x.url, texto: x.content }));
}
let sessao = null;
const FONTES = {
  web: (q) => tavily(q),
  redes: (q) => tavily(q, REDES),
  youtube: async (q) => {
    const d = await api('https://www.googleapis.com/youtube/v3/search?part=snippet&type=video,channel&maxResults=8&q=' + encodeURIComponent(q) + '&key=' + env('YOUTUBE_API_KEY'));
    return d.items.map((x) => ({
      titulo: x.snippet.title, texto: x.snippet.channelTitle, img: x.snippet.thumbnails?.default?.url,
      url: x.id.videoId ? 'https://www.youtube.com/watch?v=' + x.id.videoId : 'https://www.youtube.com/channel/' + x.id.channelId,
    }));
  },
  posts: async (q) => {
    sessao ??= (await api('https://bsky.social/xrpc/com.atproto.server.createSession', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: env('BLUESKY_HANDLE'), password: env('BLUESKY_APP_PASSWORD') }),
    })).accessJwt;
    try {
      const d = await api('https://bsky.social/xrpc/app.bsky.feed.searchPosts?limit=8&q=' + encodeURIComponent(q), { headers: { Authorization: 'Bearer ' + sessao } });
      return d.posts.map((x) => ({
        titulo: '@' + x.author.handle, texto: x.record.text,
        url: 'https://bsky.app/profile/' + x.author.handle + '/post/' + x.uri.split('/').pop(),
      }));
    } catch (e) { sessao = null; throw e; }
  },
};
const resposta = (corpo, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const db = createClient(env('SUPABASE_URL'), req.headers.get('apikey') || '', { global: { headers: { Authorization: 'Bearer ' + token } } });
    const { data } = await db.auth.getUser(token);
    if (!data?.user) return resposta({ erro: 'entre na sua conta' }, 401);
    const corpo = await req.json();
    const q = String(corpo.q || '').replace(/"/g, '').trim();
    if (!Object.hasOwn(FONTES, corpo.fonte) || q.length < 2 || q.length > 80 || bloqueado(q)) return resposta({ erro: 'pesquisa não permitida' }, 400);
    const cota = await db.rpc('usar_cota');
    if (cota.error) throw new Error('banco não configurado');
    if (!cota.data) return resposta({ erro: 'limite diário atingido' }, 429);
    let proprio = false;
    if (corpo.eu) {
      const p = await db.from('perfil').select('nome').maybeSingle();
      proprio = p.data?.nome.toLowerCase() === q.toLowerCase();
    }
    const itens = (await FONTES[corpo.fonte](q)).map((i) => ({
      ...i,
      alertas: proprio ? PADROES.filter((p) => ((i.titulo || '') + ' ' + (i.texto || '')).match(p[1])).map((p) => p[0]) : [],
      titulo: ocultar(i.titulo), texto: ocultar(i.texto).slice(0, 300),
    }));
    return resposta({ itens });
  } catch (e) {
    return resposta({ erro: e.message }, 502);
  }
});
