/**
 * Barkod bildirimi: listede OLAN bir markanın tanınmayan barkodunu o kayda ekleme isteği.
 *
 * POST /api/barkod { turnstileToken, marka, barkod }
 * Her bildirim "barkod/<firma kodu>-<marka>" dalında tek satırlık bir PR olur;
 * repo sahibi birleştirmeden listede hiçbir şey değişmez.
 * İstekte yalnızca marka adı ve barkod vardır, kişisel veri yoktur.
 */

import { ean13Gecerli, barkodKarar, onekIndeksi, ONEK_KISA, ONEK_UZUN } from '../public/barkod.js';

export const BARKOD_PREFIX = 'barkod/';
export const BARKOD_LABEL = 'barkod-bildirimi';
export const MAX_ACIK_BILDIRIM = 30; // bekleyen barkod PR'ı bu sayıya ulaşırsa yeni bildirim alınmaz

export class BildirimHatasi extends Error {}

/** GS1'in mağaza içi kullanıma ayırdığı kodlar (2, 02, 04 ile başlayanlar) hiçbir firmayı göstermez. */
export function magazaIciBarkod(barkod) {
  return /^(2|02|04)/.test(barkod);
}

/** Uygulamayla aynı kural: en uzun kod kazanır (önce 9, sonra 7 hane). */
export function barkodSahibi(idx, barkod) {
  const adlar = idx.get(barkod.slice(0, ONEK_UZUN)) || idx.get(barkod.slice(0, ONEK_KISA));
  return adlar ? adlar[0] : null;
}

/** En üstteki dizinin nesnelerinin metindeki [başlangıç, bitiş) aralıkları. */
export function kayitAraliklari(metin) {
  const araliklar = [];
  let derinlik = 0;
  let dizgede = false;
  let bas = -1;
  for (let i = 0; i < metin.length; i++) {
    const c = metin[i];
    if (dizgede) {
      if (c === '\\') i++;
      else if (c === '"') dizgede = false;
    } else if (c === '"') dizgede = true;
    else if (c === '{') {
      if (derinlik++ === 0) bas = i;
    } else if (c === '}') {
      if (--derinlik === 0) araliklar.push([bas, i + 1]);
    }
  }
  return araliklar;
}

/** Yalnızca sıra numarası verilen kaydın barkodNo değerini değiştirir; biçimin kalanı aynı kalır. */
export function barkodNoYaz(metin, sira, deger) {
  const aralik = kayitAraliklari(metin)[sira];
  if (!aralik) throw new Error('all-products.json beklenen biçimde değil');
  const [bas, son] = aralik;
  const kayit = metin.slice(bas, son);
  const alan = /("barkodNo"\s*:\s*)"(?:[^"\\]|\\.)*"/;
  if (!alan.test(kayit)) throw new Error('Kayıtta barkodNo alanı yok');
  return metin.slice(0, bas) + kayit.replace(alan, (_, on) => on + JSON.stringify(deger)) + metin.slice(son);
}

function duz(s) {
  return String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').replace(/@/g, '@\u200b').replace(/</g, '&lt;');
}

export function bildirimGovdesi({ marka, barkod, onek, eskiKodlar, yabanci }) {
  return [
    'Bu PR uygulamadaki "barkod bildir" ekranından otomatik oluşturuldu. Gönderen kişiye ait veri tutulmaz.',
    '',
    '| Marka | Okutulan barkod | Eklenecek firma kodu | Mevcut kodlar |',
    '|---|---|---|---|',
    `| ${duz(marka)} | \`${barkod}\` | \`${onek}\` | ${eskiKodlar ? `\`${duz(eskiKodlar)}\`` : '-'} |`,
    '',
    ...(yabanci ? ['### 🌐 Türkiye dışı GS1 kodu', 'Bu barkod 868/869 ile başlamıyor. Ürünün gerçekten bu markaya ait olduğunu kontrol edin.', ''] : []),
    '### Kontrol',
    `- [ ] Barkod gerçekten **${duz(marka)}** ürününe mi ait? (yanlış eşleşme başka bir ürünü yerli gösterir)`,
    `- [ ] \`${onek}\` kodu yalnızca bu firmaya mı ait?`,
    '',
    `[Barkodu internette ara](https://www.google.com/search?q=%22${barkod}%22)`,
    '',
    '**Onay:** birleştirin. **Ret:** kapatın; aynı bildirim tekrar açılmaz.',
  ].join('\n');
}

/**
 * @param istek  { marka, barkod } (bot doğrulaması çağırandan önce yapılır)
 * @param api    index.js'teki GitHub yardımcısı
 * @returns {{durum: 'gonderildi'|'bekliyor'|'kayitli'|'reddedildi', marka: string, prUrl?: string}}
 */
export async function barkodBildir(istek, env, api, { jsonPath, slugify }) {
  const barkod = String(istek.barkod || '').trim();
  if (!ean13Gecerli(barkod)) throw new BildirimHatasi('Geçerli bir 13 haneli barkod gerekli.');
  if (magazaIciBarkod(barkod))
    throw new BildirimHatasi('Bu, mağazanın kendi bastığı bir etiket (tartılı ürün vb.); firmaya ait barkod değil.');
  const aranan = slugify(String(istek.marka || ''));
  if (!aranan) throw new BildirimHatasi('Marka seçin.');

  const baseBranch = env.BASE_BRANCH || 'main';
  const baseSha = (await api(`/git/ref/heads/${baseBranch}`)).object.sha;
  const metin = await api(`/contents/${jsonPath}?ref=${baseSha}`, { raw: true });
  const liste = JSON.parse(metin);

  const sira = liste.findIndex((u) => slugify(String(u.urunAdi || '')) === aranan);
  if (sira === -1) throw new BildirimHatasi('Bu marka listede yok. "Marka öner" ile gönderebilirsiniz.');
  const marka = String(liste[sira].urunAdi);

  const idx = onekIndeksi(liste);
  const sahip = barkodSahibi(idx, barkod);
  if (sahip === marka) return { durum: 'kayitli', marka };
  if (sahip) throw new BildirimHatasi(`Bu barkod listede "${sahip}" adıyla kayıtlı.`);

  const karar = barkodKarar(barkod, idx);
  if (!['yeni7', 'blok9', 'firma9'].includes(karar.durum))
    throw new BildirimHatasi('Bu barkod otomatik eklenemiyor. "Bildir" ile bize yazabilirsiniz.');

  const dal = `${BARKOD_PREFIX}${karar.onek}-${aranan}`;
  const oncekiler = await api(`/pulls?state=all&head=${env.GITHUB_OWNER}:${encodeURIComponent(dal)}&per_page=10`);
  if (oncekiler.some((pr) => pr.state === 'open')) return { durum: 'bekliyor', marka };
  if (oncekiler.some((pr) => !pr.merged_at)) return { durum: 'reddedildi', marka };

  const acik = await api('/pulls?state=open&per_page=100');
  const bekleyenler = acik
    .map((pr) => /^barkod\/(\d+)-(.+)$/.exec((pr.head && pr.head.ref) || ''))
    .filter(Boolean)
    .map((m) => ({ onek: m[1], marka: m[2] }));
  // Her PR yalnızca main'e göre denetlenir. İki açık bildirim aynı kodu iki markaya ekleyebilir ya da
  // aynı markanın aynı satırını değiştirip çakışabilir; ikisinde de önce bekleyen sonuçlanmalı.
  if (bekleyenler.some((b) => b.onek.startsWith(karar.onek) || karar.onek.startsWith(b.onek)))
    throw new BildirimHatasi('Bu firma kodu için başka bir bildirim inceleniyor. Sonuçlandıktan sonra tekrar deneyin.');
  if (bekleyenler.some((b) => b.marka === aranan))
    throw new BildirimHatasi(`${marka} için başka bir barkod bildirimi inceleniyor. Sonuçlandıktan sonra tekrar deneyin.`);
  if (bekleyenler.length >= MAX_ACIK_BILDIRIM)
    throw new BildirimHatasi('Şu anda incelenmeyi bekleyen çok fazla bildirim var. Lütfen birkaç gün sonra tekrar deneyin.');

  const eskiKodlar = String(liste[sira].barkodNo || '').trim();
  const yeniMetin = barkodNoYaz(metin, sira, eskiKodlar ? `${eskiKodlar} ${karar.onek}` : karar.onek);
  JSON.parse(yeniMetin); // güvenlik: sonuç geçerli JSON olmalı

  const baseCommit = await api(`/git/commits/${baseSha}`);
  const blob = await api('/git/blobs', { method: 'POST', body: { content: yeniMetin, encoding: 'utf-8' } });
  const tree = await api('/git/trees', {
    method: 'POST',
    body: { base_tree: baseCommit.tree.sha, tree: [{ path: jsonPath, mode: '100644', type: 'blob', sha: blob.sha }] },
  });
  const baslik = `Barkod bildirimi: ${marka} (${karar.onek})`;
  const commit = await api('/git/commits', {
    method: 'POST',
    body: { message: `${baslik}\n\nUygulamadan gönderildi.`, tree: tree.sha, parents: [baseSha] },
  });
  try {
    await api('/git/refs', { method: 'POST', body: { ref: `refs/heads/${dal}`, sha: commit.sha } });
  } catch (e) {
    // Önceki denemeden açık PR'ı olmayan bir dal kalmışsa üzerine yaz.
    if (e.status !== 422) throw e;
    await api(`/git/refs/heads/${dal}`, { method: 'PATCH', body: { sha: commit.sha, force: true } });
  }
  const pr = await api('/pulls', {
    method: 'POST',
    body: {
      title: baslik.slice(0, 250),
      head: dal,
      base: baseBranch,
      body: bildirimGovdesi({ marka, barkod, onek: karar.onek, eskiKodlar, yabanci: karar.yabanci }),
    },
  });
  try {
    await api(`/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [BARKOD_LABEL] } });
  } catch { /* etiket isteğe bağlı */ }
  return { durum: 'gonderildi', marka, prUrl: pr.html_url };
}
