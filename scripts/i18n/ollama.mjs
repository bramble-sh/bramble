// Translation backend. Defaults to local Ollama (offline); if DEEPSEEK_API_KEY is
// set (e.g. in .env.local) it routes to DeepSeek's OpenAI-compatible API instead.
// Two shapes: `translateBatch` for arrays of short UI strings (JSON in/out,
// chunked + retried), and `translateText` for a single prose blob.

import { LOCALES } from "./locales.mjs";
import { cutShort, messageError } from "./message-syntax.mjs";

const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY;
const API_BASE = process.env.I18N_API_BASE ?? "https://api.deepseek.com";
const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://localhost:11434";
// For a local model that thinks before answering: "false", or a level it takes ("low", "high").
// Unset leaves the model's own default.
const THINK = process.env.I18N_THINK;
const think = THINK === undefined ? {} : { think: THINK === "false" ? false : THINK };
const MODEL = process.env.I18N_MODEL ?? (DEEPSEEK_KEY ? "deepseek-v4-pro" : "gemma4:e4b-mlx");
// Small models drop/add an item on long arrays; smaller chunks validate far more
// reliably (a mismatch forces a slow per-string fallback for the whole chunk).
// DeepSeek handles bigger batches fine, so widen the chunk there.
const CHUNK = Number(process.env.I18N_CHUNK ?? (DEEPSEEK_KEY ? 40 : 10));

export const modelInfo = DEEPSEEK_KEY
	? `${MODEL} @ deepseek`
	: `${MODEL} @ ${OLLAMA_HOST}${THINK === undefined ? "" : `, thinking ${THINK}`}`;

// Every language at once on DeepSeek. A local Ollama answers one request at a time, so there they
// would only queue, long enough to hit fetch's timeout; it keeps going one language after another.
// Waits for every language before reporting a failure, so finished ones still get recorded.
// I18N_ONLY=ru,ar narrows a run to those codes.
const ONLY = process.env.I18N_ONLY?.split(",");
export async function forEachLocale(fn, locales = LOCALES) {
	const chosen = ONLY ? locales.filter((l) => ONLY.includes(l.code)) : locales;
	if (!DEEPSEEK_KEY) {
		for (const locale of chosen) await fn(locale);
		return;
	}
	const failed = (await Promise.allSettled(chosen.map(fn))).find((r) => r.status === "rejected");
	if (failed) throw failed.reason;
}

const GUIDANCE =
	`Keep the tone concise and trustworthy. Write buttons, labels and short captions the way ` +
	`native UI does — normally the infinitive ("Neues Login erstellen", "Crear una cuenta", ` +
	`"Créer un compte", "Creare un account") — not as an instruction addressed to the user. ` +
	`Where a string IS a full sentence, use a FORMAL register ("Sie", "usted", "vous", "Lei"), ` +
	`its imperative too ("Wählen Sie", "Elija", "Choisissez", "Scelga"); never use informal ` +
	`address, not even in a short tip. A short instruction that ends a message ("Try again.") is ` +
	`such a sentence, said to the reader: "Versuchen Sie es erneut.", "Inténtelo de nuevo.", ` +
	`"Réessayez.", "Tente novamente.", "Riprovi.", "Повторите попытку.", "أعد المحاولة.", ` +
	`"دوباره تلاش کنید.", "יש לנסות שוב.", never a button's infinitive or noun ("Erneut versuchen.", ` +
	`"Réessayer.", "Повторить.", "إعادة المحاولة.", "ניסיון חוזר."). Keep every word that changes ` +
	`what a sentence says, such as "another", "already" or "only", and every "not": "don't work" ` +
	`never becomes "work". ` +
	`Preserve placeholders verbatim and in place ({appName}, %s, ` +
	`%d, %@, %lld, %1$s and similar). Never translate brand or standard terms (Bramble, ` +
	`Face ID, Touch ID, Optic ID, AES-256-GCM, KeePass, TOTP). A vault has no user account: ` +
	`"locked out" means unable to open the vault, so never add a word for account. In Spanish, "vault" is "caja fuerte", never "bóveda", and it is feminine ("cada una", "creada"). ` +
	`In French, "vault" is "coffre-fort", plural "coffres-forts" (both words take the s). ` +
	`In Italian, "vault" is "cassaforte", plural "casseforti" (one word), and a saved "login" (the kind of entry) is "accesso", plural "accessi". ` +
	`In Italian, a label with "me" ("Remind me") is an infinitive ("Ricordarmi"), never an informal imperative ("Ricordamelo"); ` +
	`a sentence addressing the reader uses Lei, its possessive in lowercase ("ciò che non indica", "il suo dispositivo"), never the plural voi ("indicate", "vostro"), and tells them to do something in the Lei imperative ("la sblocchi di nuovo", "esegua", "lo scarichi"), never an infinitive ("sbloccarla di nuovo"), the voi imperative ("scaricatelo"), or the tu imperative with its pronoun joined on ("aprila", "scaricalo"): in the Lei imperative the pronoun comes first ("la apra", "lo scarichi"). ` +
	`In Bengali, an everyday verb stays Bengali ("মনে করিয়ে দিন"), never English in Bengali script ("রিমাইন্ড করুন"). ` +
	`In German, a quotation opens with „ and closes with “, and "Remind me" is "erinnern" or "mich erinnern", never "an mich erinnern" (that is "remember me"). ` +
	`In Russian, address the reader as "вы" in lower case, and write buttons as the infinitive ("Создать хранилище", "Удалить запись"); "vault" is "хранилище", "entry" is "запись", a saved "login" (the kind of entry) is "логин" (plural "логины"), "master password" is "мастер-пароль", "passkey" is "ключ доступа", "security key" is "ключ безопасности", "desktop app" is "настольное приложение"; "emergency code" is "аварийный код", an "account number" is "номер аккаунта", an email "alias" is "псевдоним", a "tag" is "тег". ` +
	`In Simplified Chinese, write Simplified characters only, address the reader as "您" where a pronoun is needed, and use full-width punctuation (，。：？！“”) in Chinese text; a button is a short verb phrase ("创建保险库"); "vault" is "保险库", "entry" is "条目", a saved "login" (the kind of entry) is "登录信息", "master password" is "主密码", "passkey" is "通行密钥", "security key" is "安全密钥"; an "item" is "条目", never "项目"; "autofill" is "自动填充", never "AutoFill"; "desktop app" is "桌面应用", never "桌面版"; a device "passcode" is "设备密码", never bare "密码"; "secure note" is "安全笔记", never "安全备注"; "account" is "账户" ("账号" is the account number); a "phone" (the device) is "手机", never "电话" (a telephone); "passphrase" is "密码短语", never "口令短语"; the mailbox relay is "邮箱中转". ` +
	`In Arabic, write Modern Standard Arabic with Arabic punctuation (، ؛ ؟); a button or label is a verbal noun ("إنشاء خزنة", "حذف العنصر"), and a sentence telling the reader to do something uses the polite imperative ("أدخل"); "vault" is "خزنة" (plural "خزائن"), "entry" is "عنصر", a saved "login" (the kind of entry) is "بيانات تسجيل الدخول", "master password" is "كلمة المرور الرئيسية", "passkey" is "مفتاح المرور", "security key" is "مفتاح الأمان", "desktop app" is "تطبيق سطح المكتب", "a backup" is "نسخة احتياطية" (feminine: "هذه النسخة الاحتياطية"); a device "passcode" is "رمز الدخول", a "relay" is "المرحّل". ` +
	`In Persian, write Persian letters (ی and ک, never the Arabic ي and ك), the zero-width non-joiner in forms such as "می‌شود", Persian punctuation (، ؛ ؟), and the formal plural "شما" with its verbs ("وارد کنید", "انتخاب کنید"); a button is a noun or verbal noun ("ذخیره", "حذف مورد"); "vault" is "گاوصندوق", "entry" is "مورد", a saved "login" (the kind of entry) is "اطلاعات ورود", "their own section" is "بخش مخصوص به خود", "password" is "رمز عبور", "master password" is "رمز عبور اصلی", "passkey" is "کلید عبور", "security key" is "کلید امنیتی"; "autofill" is "تکمیل خودکار", never "پر کردن خودکار"; "authenticator" is "رمزساز", so a "password generator" is "سازندهٔ رمز عبور", never "رمزساز"; "import" is "درون‌ریزی" and "export" is "برون‌بری" (a file: "فایل برون‌بری"), never "ورود" (that is sign-in), "وارد کردن", "خروجی" or "برون‌ریزی"; "backup" is "نسخهٔ پشتیبان", never "نسخهٔ احتیاطی"; "mailbox" is "صندوق پیام", never "صندوق پست"; a "relay" is "رله"; a "bucket" is "باکت"; "Cancel" is "انصراف", never "لغو"; a "shell" is "پوسته", never "شل"; "PIN" is "پین"; a "screenshot" is "نماگرفت". ` +
	`In Korean, "vault" is "보관함", never "볼트"; a setting's or button's name inside a sentence goes in quotation marks, and "X no longer fails" is "X이(가) 더 이상 실패하지 않습니다": always write "더 이상". ` +
	`In Hebrew, never address the reader with a gendered form: a button or label is a verbal noun or infinitive ("שמירה", "יצירת כספת"), and an instruction is impersonal ("יש להזין", "אפשר לבחור") or infinitive, never a masculine or feminine imperative ("הזן", "הזיני"); "vault" is "כספת" (plural "כספות"), "entry" is "פריט", a saved "login" (the kind of entry) is "פרטי כניסה", "master password" is "סיסמה ראשית", "passkey" is "מפתח גישה", "security key" is "מפתח אבטחה", "attachment" is "קובץ מצורף" (plural "קבצים מצורפים"); a number comes before its noun with no article ("# קבצים מצורפים", never "# הקבצים"); "unlock" is "פתיחה" ("פתיחת הכספת"), never "ביטול נעילה"; an email "alias" is "כינוי" ("כינוי דוא״ל"), never "כתובת חלופית"; a "relay" is "שרת ממסר"; "pair" is "צימוד"; a "secure note" is "פתק מאובטח"; "biometrics" is "זיהוי ביומטרי", never bare "ביומטריה"; a device "passcode" is "קוד גישה"; an "access token" is "אסימון גישה"; "peer-to-peer" is "עמית לעמית"; "Redo" is "ביצוע חוזר" ("חזרה" is Back); "Select all" is "בחירת הכול"; "Not now" is "לא עכשיו"; write "דוא״ל" with the gershayim ״, never an ASCII quote; Bramble is masculine ("Bramble הוא", "Bramble מייצר"); "פרטי כניסה" is plural ("פרטי כניסה קיימים"); a named setting is definite ("כשההגדרה ״X״ מופעלת", never "כשהגדרה"). ` +
	`In Arabic, Persian and Hebrew, keep Latin terms (Bramble, Face ID, URLs, file names) in Latin letters as they are. ` +
	`Names stay names: Apple, Google, Rust (the programming language), GitHub and other companies or products are never translated as common words (not the fruit, not corrosion). An operating system app is called what that system calls it in the language: Apple's "Passwords" app is "密码" in Chinese and "סיסמאות" in Hebrew. Where a language gives a product a gender, Bramble is masculine. "Bramble Mailbox" and similar names follow the language's word order for an owner ("תיבת הדואר של Bramble", "صندوق بريد Bramble"), never the English order. Translate every ordinary word, technical ones too ("envelope encryption", "peer-to-peer", "AutoFill" as the feature): only brand and standard terms stay in English. Use one word for one thing across a whole text, the same word the app uses, and one form of address from start to end. Keep who does what: "once a day it tells you" is something the app does, never "if you run it once a day". A button's spoken name that adds to its visible label ("Duplicate entry" for a button reading "Duplicate", "Add New" for "New") is translated as the same verb with the same words, then the addition ("Dupliquer" and "Dupliquer l'entrée", never "Entrée en double"): voice control users say the visible word, so the name must contain it. ` +
	`Words this app uses in one sense only: an entry's "name" (a login's, a card's) is the title the user gave it, like "Facebook", never a person's name (in Chinese "名称", never "姓名"), and so is an app's name (in Russian "название", never "имя"); in Arabic "each app's icon and name" is "أيقونة كل تطبيق واسمه", the pronoun agreeing with the app; a "bucket" is S3 cloud storage, never a trash bin; the "save card" is the prompt that offers to save a login, not a payment card; "auto-renew" is a subscription renewing, not a software update; a "tip" is money given to support the app; an SSH key's "fingerprint" is its key fingerprint; a "relay" is a network relay server. ` +
	`"They" for someone unnamed ("Did someone else…? They…") is one person: "diese Person", "esa persona", "cette personne", "quella persona", "essa pessoa", "этот человек", "그 사람", "此人", "هذا الشخص", "آن شخص", "אותו אדם", never a plural. ` +
	`"That device" or "that browser" is the other one, not the one in use: keep "that" apart from "this". ` +
	`A "key file" is a file and a "security key" is a small USB or NFC device: never one for the other. ` +
	`A "key" alone that unlocks a vault is a security key or a passkey: in Spanish "llave", never "clave"; in Bengali "কী", never "কি". ` +
	`A "second factor" is what a vault asks for beside its master password, and "two-factor" uses the same word for factor: ` +
	`"zweiter Faktor" and "Zwei-Faktor-" in German, "두 번째 인증 수단" and "이중 인증" in Korean, "第二因素" and "双因素" in Simplified Chinese, ` +
	`"второй фактор" and "двухфакторный" in Russian, "العامل الثاني" and "بعاملين" in Arabic, "عامل دوم" and "دو عاملی" in Persian (it describes the unlocking, not the vault), "הגורם השני" and "דו־גורמי" in Hebrew. ` +
	`"Two-factor" on its own, as a title, is two-factor protection: "Zwei-Faktor-Schutz", "Protección de dos factores", "Protection à deux facteurs", "Protezione a due fattori", "Proteção de dois fatores", "이중 인증", "দুই-ফ্যাক্টর সুরক্ষা", "Двухфакторная защита", "双因素保护", "الحماية بعاملين", "محافظت دو عاملی", "הגנה דו־גורמית". ` +
	`"Opens with your master password only" says nothing else is needed, not that nothing else opens it: "allein mit Ihrem Master-Passwort", "con solo su contraseña maestra", "avec votre seul mot de passe principal", "con la sola password principale", "마스터 비밀번호만으로". ` +
	`"Master password" is "mot de passe principal" in French and "senha mestra" in Brazilian Portuguese. ` +
	`An "unlock method" is "Entsperrmethode" in German. ` +
	`A button that acts on something named by a placeholder ("Unlock %@", a vault's own name) keeps the order and the words the language's buttons have: "%@ entsperren" in German, the verb last, and "باز کردن قفل %@" in Persian ("باز کردن" alone is Open). ` +
	`An "it" or "its" that stands for a vault, a backup or a file takes that noun's gender. ` +
	`In an ICU plural, a bare # stands for the count: keep it exactly as #, never {#} or {count}. ` +
	`Write a branch for every plural form the target language has, each with the noun form that count takes: Russian needs one, few, many and other ("# вложение", "# вложения", "# вложений"), also after an adjective ("Сохраняются последние # копии" in few, "Сохраняются последние # копий" in many); Arabic needs zero, one, two, few, many and other, and its one and two branches name the count in words without # ("مرفق واحد", "مرفقان"). In Arabic the noun after the number follows the number: few (3-10) takes the genitive plural ("# مرفقات"), many (11-99) the accusative singular ("# مرفقًا"), other (100 and up) the genitive singular ("# مرفق"); a dual after a verb or preposition takes -ين ("تخزين مرفقين"). ` +
	`Only the counted words change between its branches: the rest agrees with its own subject in every branch ("Creata {name} con # voci", never "Create {name} con # voci").`;

// Appended to the translation prompts: a cheap self-review pass catches the failures we
// otherwise only detect after the fact (count/placeholder drift) or not at all (stilted
// phrasing), and costs one round trip instead of a retry.
const SELF_CHECK =
	`Before answering, re-read each translation and check it: the item count and order match ` +
	`the input, every placeholder is intact, the register is right, and a native speaker would ` +
	`phrase it that way in an app. Silently fix any that fail, then output the final result.`;

export async function chat(system, user) {
	const messages = [
		{ role: "system", content: system },
		{ role: "user", content: user },
	];
	let content;
	if (DEEPSEEK_KEY) {
		const res = await fetch(`${API_BASE}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${DEEPSEEK_KEY}` },
			body: JSON.stringify({ model: MODEL, temperature: 0, messages }),
		});
		if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${await res.text()}`);
		content = (await res.json()).choices?.[0]?.message?.content ?? "";
	} else {
		const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: MODEL,
				stream: false,
				options: { temperature: 0 },
				messages,
				...think,
			}),
		});
		if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
		content = (await res.json()).message?.content ?? "";
	}
	// Some reasoning models wrap a scratchpad in <think>…</think>; drop it.
	return content.replace(/<think>[\s\S]*?<\/think>/g, "");
}

// Placeholders that must survive translation unchanged: {x}, %@, %lld, %s, %1$s, etc., and the
// tags that stand for an element, a link or a button among them (<0>, </0>, <1/>).
// The braced form is deliberately identifier-only, so the inner text of an ICU plural
// ("{# selected}") reads as translatable copy rather than as a placeholder to preserve. So does a
// branch that is one word ("one {Supprimer}").
const PLACEHOLDER =
	/(?<!\b(?:zero|one|two|few|many|other)\s*|=\d+\s*)\{\s*[\w.$]+\s*\}|%[0-9]*\$?[@a-z]+|<\/?\d+\/?>/gi;
// Which placeholders, not how often: a language with more plural branches than English (Russian's
// few and many) repeats a branch's placeholder in each.
export const placeholders = (s) => [...new Set(s.match(PLACEHOLDER) ?? [])].sort().join(",");

// ICU plural/select: the argument and its form must survive, but each category's text is
// exactly what we're asking to have translated. Comparing the whole message byte-for-byte
// (what a naive `{[^}]+}` scan does) rejects every correct plural translation.
const ICU_ARG = /\{\s*([\w.$]+)\s*,\s*(plural|selectordinal|select)\s*,/gi;
const ICU_CATEGORY = /(?:^|[{\s])(zero|one|two|few|many|other|=\d+)\s*\{/gi;
const icuArgs = (s) =>
	[...s.matchAll(ICU_ARG)].map((m) => `${m[1]}:${m[2].toLowerCase()}`).sort().join(",");
const icuCategories = (s) => new Set([...s.matchAll(ICU_CATEGORY)].map((m) => m[1]));

// The plural forms the target language has, from the locale whose name the prompt starts with;
// null when none matches (keep the English categories then).
function pluralCategories(language) {
	const locale = LOCALES.find((l) => language.startsWith(l.name));
	return locale ? new Set(new Intl.PluralRules(locale.code).resolvedOptions().pluralCategories) : null;
}

// Every category the source declares must still be there, if the target language has it: Chinese
// has only "other", so English's "one" rightly goes. Extra ones are fine: a language with richer
// plural rules than English (few/many) legitimately adds them.
function icuMismatch(src, out, language) {
	if (icuArgs(src) !== icuArgs(out)) return true;
	const got = icuCategories(out);
	const has = pluralCategories(language);
	return [...icuCategories(src)].some((c) => !got.has(c) && (!has || has.has(c) || /^=/.test(c)));
}

/** A label or title with no full stop gets none in translation, which the model adds to anything
 * that reads as a sentence. An ellipsis stays. */
export const matchFullStop = (source, translated) =>
	/[.!?:…。।۔]["'”’»)]*\s*$/.test(source) ? translated : translated.replace(/(?<![.．])[.。।۔]\s*$/, "");

async function batchOnce(language, strings) {
	const system =
		`You are a professional software-UI translator localizing a privacy-focused ` +
		`password manager into ${language}. ${GUIDANCE} ${SELF_CHECK} Output ONLY a JSON array ` +
		`of the translated strings in the same order as the input, nothing else.`;
	const text = await chat(system, JSON.stringify(strings));
	const json = text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
	const parsed = JSON.parse(json);
	if (parsed.length !== strings.length) {
		throw new Error(`count mismatch: sent ${strings.length}, got ${parsed.length}`);
	}
	const out = parsed.map((text, i) => matchFullStop(strings[i], text));
	// A dropped/mangled placeholder (e.g. %@ -> @) breaks formatting at runtime; reject so
	// the caller retries, then falls back to per-string.
	strings.forEach((src, i) => {
		if (placeholders(src) !== placeholders(out[i]) || icuMismatch(src, out[i], language)) {
			throw new Error(`placeholder mismatch in ${JSON.stringify(out[i])}`);
		}
		if (cutShort(src, out[i])) throw new Error(`cut at a quotation mark: ${JSON.stringify(out[i])}`);
		// A message the source's compiler takes and the translation's it doesn't ("{#}" for "#"):
		// compiled, it would drop out of the catalog and show as its id.
		if (!messageError(src) && messageError(out[i])) {
			throw new Error(`Lingui can't compile ${JSON.stringify(out[i])}`);
		}
	});
	return out;
}

// Small models occasionally return the wrong array length; retry, then fall back
// to one-at-a-time (always 1:1).
async function resilient(language, strings, attempts = 3) {
	for (let i = 0; i < attempts; i++) {
		try {
			return await batchOnce(language, strings);
		} catch (e) {
			if (i < attempts - 1) continue;
			if (strings.length === 1) throw e;
			console.warn(`    chunk failed (${e.message}); per-string fallback`);
			const out = [];
			for (const s of strings) {
				// One string that never comes back right stays empty, for i18n:check to report,
				// rather than costing the run every translation before it.
				const one = await resilient(language, [s], attempts).catch((err) => {
					console.warn(`    left untranslated (${err.message}): ${JSON.stringify(s)}`);
					return [""];
				});
				out.push(...one);
			}
			return out;
		}
	}
}

export async function translateBatch(language, strings) {
	const out = [];
	for (let i = 0; i < strings.length; i += CHUNK) {
		out.push(...(await resilient(language, strings.slice(i, i + CHUNK))));
	}
	return out;
}

export async function translateText(language, text, extra = "") {
	const system =
		`You are a professional translator localizing marketing/store copy for a ` +
		`privacy-focused password manager into ${language}. ${GUIDANCE} Preserve line ` +
		`breaks and formatting. ${extra} ${SELF_CHECK} Output ONLY the translated text, nothing else.`;
	return (await chat(system, text)).trim();
}

// Shorten text to at most `limit` characters, intelligently. `kind` is "keywords"
// (comma-separated; drop least-important terms) or "text" (rephrase tighter).
// Tries the model a few times, keeping the best under-limit candidate.
export async function fitToLimit(language, text, limit, kind) {
	let best = text.trim();
	for (let i = 0; i < 3 && best.length > limit; i++) {
		const system =
			kind === "keywords"
				? `You are optimizing an App Store keyword list in ${language}. Shorten it to AT ` +
					`MOST ${limit} characters total (counting commas) by dropping the least valuable ` +
					`keywords and preferring shorter synonyms. Keep it separated by the ASCII comma (,), never the Arabic or Chinese comma (، ，), with NO spaces ` +
					`after commas, keep the highest-value search terms, keep brand/standard terms ` +
					`(Bramble, TOTP, KeePass). ${GUIDANCE} Output ONLY the keyword list.`
				: `You are editing App Store copy in ${language}. Rewrite the text so it is AT MOST ` +
					`${limit} characters while preserving the core meaning and a natural, formal tone. ` +
					`Be concise; drop secondary clauses if needed. ${GUIDANCE} Output ONLY the rewritten text.`;
		const out = (await chat(system, best)).trim().replace(kind === "keywords" ? /\s*,\s*/g : / +/g, kind === "keywords" ? "," : " ");
		if (out && out.length < best.length) best = out;
	}
	return best;
}
