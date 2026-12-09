import { readFileSync } from 'node:fs';

const chrome = {
  Language: { de: 'Sprache', ko: '언어', 'pt-br': 'Idioma', tr: 'Dil', 'zh-tw': '語言', ja: '言語', fr: 'Langue', es: 'Idioma', ru: 'Язык', it: 'Lingua', vi: 'Ngôn ngữ', id: 'Bahasa' },
  Home: { de: 'Start', ko: '홈', 'pt-br': 'Início', tr: 'Ana sayfa', 'zh-tw': '首頁', ja: 'ホーム', fr: 'Accueil', es: 'Inicio', ru: 'Главная', it: 'Home', vi: 'Trang chủ', id: 'Beranda' },
  'Frequently Asked Questions': { de: 'Häufige Fragen', ko: '자주 묻는 질문', 'pt-br': 'Perguntas frequentes', tr: 'Sık sorulan sorular', 'zh-tw': '常見問題', ja: 'よくある質問', fr: 'Questions fréquentes', es: 'Preguntas frecuentes', ru: 'Частые вопросы', it: 'Domande frequenti', vi: 'Câu hỏi thường gặp', id: 'Pertanyaan umum' },
  'Official Sources & Acceptance Records': { de: 'Offizielle Quellen und Prüfbelege', ko: '공식 출처와 검증 기록', 'pt-br': 'Fontes oficiais e registros de aceitação', tr: 'Resmi kaynaklar ve doğrulama kayıtları', 'zh-tw': '官方來源與驗收記錄', ja: '公式出典と検証記録', fr: 'Sources officielles et preuves de validation', es: 'Fuentes oficiales y registros de aceptación', ru: 'Официальные источники и записи проверки', it: 'Fonti ufficiali e prove di validazione', vi: 'Nguồn chính thức và biên bản nghiệm thu', id: 'Sumber resmi dan catatan penerimaan' },
  'WATCH TECHNICAL GUIDE / SESSION HANDOFF': { de: 'WATCH TECHNISCHER LEITFADEN / SITZUNGSÜBERGABE', ko: 'WATCH 기술 가이드 / 세션 핸드오프', 'pt-br': 'GUIA TÉCNICO WATCH / TRANSFERÊNCIA DE SESSÃO', tr: 'WATCH TEKNİK KILAVUZU / OTURUM DEVİR', 'zh-tw': 'WATCH 技術指南 / 本機會話接力', ja: 'WATCH 技術ガイド / セッション引き継ぎ', fr: 'GUIDE TECHNIQUE WATCH / RELAIS DE SESSION', es: 'GUÍA TÉCNICA DE WATCH / RELEVO DE SESIÓN', ru: 'ТЕХНИЧЕСКОЕ РУКОВОДСТВО WATCH / ПЕРЕДАЧА СЕАНСА', it: 'GUIDA TECNICA WATCH / PASSAGGIO DI SESSIONE', vi: 'HƯỚNG DẪN KỸ THUẬT WATCH / CHUYỂN PHIÊN', id: 'PANDUAN TEKNIS WATCH / SERAH TERIMA SESI' },
  Published: { de: 'Veröffentlicht', ko: '게시', 'pt-br': 'Publicado', tr: 'Yayın', 'zh-tw': '發布日期', ja: '公開日', fr: 'Publié', es: 'Publicado', ru: 'Опубликовано', it: 'Pubblicato', vi: 'Xuất bản', id: 'Diterbitkan' },
  Modified: { de: 'Aktualisiert', ko: '수정', 'pt-br': 'Atualizado', tr: 'Güncelleme', 'zh-tw': '更新日期', ja: '更新日', fr: 'Modifié', es: 'Actualizado', ru: 'Обновлено', it: 'Aggiornato', vi: 'Cập nhật', id: 'Diperbarui' },
  'Applies to': { de: 'Gilt für', ko: '적용 버전', 'pt-br': 'Aplica-se a', tr: 'Geçerli sürüm', 'zh-tw': '適用版本', ja: '対象バージョン', fr: 'S’applique à', es: 'Aplica a', ru: 'Применимо к', it: 'Si applica a', vi: 'Áp dụng cho', id: 'Berlaku untuk' },
  // 指南来源列表的核对日期标签；日期本身是结构值（accessed），只有这个词需要翻译。
  Checked: { zh: '已核对', en: 'Checked', 'zh-tw': '已核對', ja: '確認日', ko: '확인일', de: 'Geprüft', fr: 'Vérifié', 'pt-br': 'Verificado', es: 'Verificado', ru: 'Проверено', it: 'Verificato', id: 'Diperiksa', tr: 'Kontrol edildi', vi: 'Đã kiểm tra' },
  'Return to Watch Home': { de: 'Zurück zur Watch-Startseite', ko: 'Watch 홈으로', 'pt-br': 'Voltar à página do Watch', tr: 'Watch ana sayfasına dön', 'zh-tw': '返回會話接力首頁', ja: 'Watch のホームへ戻る', fr: 'Retour à l’accueil Watch', es: 'Volver al inicio de Watch', ru: 'На главную Watch', it: 'Torna alla home di Watch', vi: 'Về trang chủ Watch', id: 'Kembali ke beranda Watch' },
  'Download Watch Desktop': { de: 'Watch Desktop laden', ko: 'Watch 데스크톱 받기', 'pt-br': 'Baixar o Watch Desktop', tr: 'Watch Desktop’u indir', 'zh-tw': '下載 Watch 桌面端', ja: 'Watch デスクトップを入手', fr: 'Télécharger Watch Desktop', es: 'Descargar Watch Desktop', ru: 'Скачать Watch Desktop', it: 'Scarica Watch Desktop', vi: 'Tải Watch Desktop', id: 'Unduh Watch Desktop' },
  // 页脚 docs 导航里的固定链接文案；zh 是手写稿，也在这里给值（此前构建脚本直接写死简体「同类工具」，
  // 结果 zh-tw 页脚混进了简体字）。缺语言时抛错，避免又落到某一种语言上。
  'Comparable Tools': { zh: '同类工具', 'zh-tw': '同類工具', en: 'Comparable Tools', ja: '類似ツール', ko: '유사 도구', fr: 'Outils comparables', de: 'Vergleichbare Tools', es: 'Herramientas comparables', 'pt-br': 'Ferramentas comparáveis', ru: 'Похожие инструменты', it: 'Strumenti simili', tr: 'Benzer araçlar', vi: 'Công cụ tương tự', id: 'Alat serupa' },
};

const mapString = (value, dictionary, locale) => {
  if (Object.hasOwn(dictionary, value)) return dictionary[value];
  if (chrome[value]?.[locale]) return chrome[value][locale];
  throw new Error(`missing translation for: ${value.slice(0, 80)}`);
};

// 结构性字段永远不翻译：语言包会把 table / info / steps 这类枚举值当普通词收录，
// 译走后 renderBlock 的 switch 匹配不到英文 type，整块内容被静默丢弃（构建也不报错）。
// `language` 只在代码块里是结构标识；content 里的 `language` 是语言菜单标题，必须照常翻译
// （第 708 轮审计：按 key 名全局豁免让 9 种语言的菜单标题回落英文）。
const STRUCTURAL_KEYS = new Set(['slug', 'type', 'tone', 'url']);

// 行数组里的结构列：这些值不是文案，而是渲染用的标识。
// mechanismItems 每行是 [icon 名, 标题, 正文]（build-site 直接拼 /icons.svg#<名>）；
// paths 每行是 [路径, 入口, 证据, 分类, 状态]（分类同时是 data-category、徽章颜色与筛选键）；
// antigravityItems 每行是 [标题, 命令, 说明]（命令是要照抄的标识符，译走即失效）。
// 语言包会把它们当普通词收录（de.json 里 search / limited 本就是独立键），译走后图标消失、
// 徽章变色、筛选一行不剩，而 site:locales 与 site:build 都不报错。
const STRUCTURAL_CELLS = new Map([
  ['mechanismItems', new Set([0])],
  ['paths', new Set([3])],
  ['antigravityItems', new Set([1])],
]);

const isStructuralCell = (key, cellIndex) => cellIndex !== undefined && STRUCTURAL_CELLS.get(key)?.has(cellIndex) === true;

// 语言标签与 ISO 日期是标识而不是文案：`content.lang` 进 `<html lang>`，指南来源的
// `sources[].accessed` 是访问日期。按 key + 值形状判定，而不是全局豁免 key 名
// （第 708 轮：`language` 在代码块里是标识、在语言菜单里是标题）。
const LANG_TAG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isStructuralKey = (key, parent, cellIndex, value) =>
  STRUCTURAL_KEYS.has(key)
  || (key === 'language' && parent?.type === 'code')
  || (key === 'lang' && typeof value === 'string' && LANG_TAG.test(value))
  || (key === 'accessed' && typeof value === 'string' && ISO_DATE.test(value))
  || isStructuralCell(key, cellIndex);

const mapValue = (value, dictionary, locale, key, parent, cellIndex) => {
  if (typeof value === 'string') return isStructuralKey(key, parent, cellIndex, value) ? value : mapString(value, dictionary, locale);
  if (Array.isArray(value)) {
    return value.map((item) =>
      Array.isArray(item)
        // 行数组：外层下标是行号，只有内层下标是列位置
        ? item.map((cell, column) => mapValue(cell, dictionary, locale, key, parent, column))
        : mapValue(item, dictionary, locale, key, parent));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([childKey, item]) => [childKey, mapValue(item, dictionary, locale, childKey, value)]));
  }
  return value;
};

/** 取页面外壳固定文案（chrome 表）；语言缺失时抛错，避免静默落到别的语言上 */
export function chromeText(key, locale) {
  const value = chrome[key]?.[locale];
  if (!value) throw new Error(`missing chrome translation for ${key} (${locale})`);
  return value;
}

export function loadLocaleDictionary(file) {
  const dictionary = JSON.parse(readFileSync(file, 'utf8'));
  if (!dictionary || typeof dictionary !== 'object' || Array.isArray(dictionary)) {
    throw new Error(`translation file is not an object: ${file}`);
  }
  // 空串 / null 以前会被 mapString 原样返回：页面静默变空白，或者在下游的
  // `t.updated.includes(...)` 处炸成 TypeError（把缺翻译伪装成代码崩溃）。
  const bad = Object.entries(dictionary).filter(([, value]) => typeof value !== 'string' || value.trim() === '');
  if (bad.length) {
    throw new Error(`translation file has ${bad.length} empty or non-string entries (first: ${JSON.stringify(bad[0][0])}): ${file}`);
  }
  return dictionary;
}

export function translateContent(english, dictionary, locale) {
  return mapValue(english, dictionary, locale);
}

export function translateGuideLocale(englishLocale, dictionary, locale) {
  return mapValue(englishLocale, dictionary, locale);
}
