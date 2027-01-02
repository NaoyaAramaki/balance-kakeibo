(() => {
	'use strict';

	const queryCompare = (() => {
		try {
			const p = new URLSearchParams(window.location.search).get('compare');
			if (p === 'true') return true;
			if (p === 'false') return false;
			return null;
		} catch (_) {
			return null;
		}
	})();

	const API_CONFIG = {
		endpointUrl: 'https://script.google.com/macros/s/AKfycbwbS11mBix0bAJMEKnfadBR6JBxq3_VmdQGLYfDrM_mc1K3scKGdZcUItUZHCvRFE94jw/exec' // GAS Webアプリ（/exec）のURLを後で設定
	};

	async function callGasApi(action, { year = '', payload = {}, idToken = '' } = {}) {
		if (!API_CONFIG.endpointUrl) {
			throw new Error('GAS API URL が未設定です（デモモードで動作中）。');
		}

		const response = await fetch(API_CONFIG.endpointUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain;charset=utf-8' },
			redirect: 'follow',
			body: JSON.stringify({
				action,
				idToken: idToken || STATE.idToken || '',
				year: year || STATE.currentYear || '',
				payload
			})
		});

		if (!response.ok) {
			const err = new Error(`HTTP ${response.status} で API 呼び出しに失敗しました。`);
			err.code = 'HTTP_ERROR';
			throw err;
		}

		const json = await response.json();
		if (!json || json.ok !== true) {
			const err = new Error((json && json.error) || 'API 処理に失敗しました。');
			err.code = (json && json.code) || 'API_ERROR';
			throw err;
		}

		return json.data;
	}

	const GIS_CONFIG = {
		clientId: '1014559900063-rro768hpf250glj1q2s6jj4tusfaddru.apps.googleusercontent.com' // Google Cloud Console で発行した OAuth クライアントIDを設定
	};

	// STATE 拡張プロパティ（初期値）
	// 

	let STATE = {
		idToken: '',
		authErrorReason: '',
		spreadsheetId: '',
		isLoggedIn: false,
		isAdmin: false,
		email: '',
		demoRole: 'admin',
		demoCompareEnabled: queryCompare !== null ? queryCompare : false,
		years: [],
		defaultYear: '',
		currentYear: String(new Date().getFullYear()),
		journals: [],
		summaries: [],
		accounts: [],
		budgets: [],
		prevAccounts: [],
		prevJournals: [],
		currentOcrTokens: [],
		currentPreviewDataUrl: ''
	};

	let PENDING_IMPORT_NEW = [];
	let PENDING_IMPORT_DUPS = [];

	const TABLE_SORT_STATE = {
		journalTable: { key: '', dir: 'asc' },
		summaryTable: { key: '', dir: 'asc' },
		trialTable: { key: '', dir: 'asc' }
	};

	function isCompareModeEnabled() {
		if (queryCompare !== null) return queryCompare;
		if (!STATE.isLoggedIn) return STATE.demoRole === 'admin' && Boolean(STATE.demoCompareEnabled);
		return false;
	}

	// =========================================================================
	// 共通ユーティリティ・通知
	// =========================================================================
	const toastEl = document.getElementById('toast');
	let toastTimer = null;
	function showToast(msg, type = 'success') {
		if (!toastEl) return;
		toastEl.textContent = msg;
		toastEl.className = 'toast show ' + type;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
	}

	function escapeHtml(s) {
		return String(s ?? '')
			.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	}

	function parseYen(v) {
		if (typeof v === 'number') return v;
		const n = Number(String(v ?? '0').replace(/[^\d.-]/g, ''));
		return Number.isNaN(n) ? 0 : n;
	}

	function formatYen(v) {
		return '¥' + Math.round(Number(v) || 0).toLocaleString();
	}

	function formatDateWithDow(dateStr) {
		if (!dateStr) return '';
		if (/^\d{2}\/\d{2}\s*\(.\)$/.test(dateStr)) return dateStr;
		const m = String(dateStr).match(/(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})/);
		if (!m) return dateStr;
		const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
		const dows = ['日', '月', '火', '水', '木', '金', '土'];
		return `${String(m[2]).padStart(2, '0')}/${String(m[3]).padStart(2, '0')} (${dows[d.getDay()]})`;
	}

	function toIsoDateInput(dateStr, year) {
		const mFull = String(dateStr).match(/(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})/);
		if (mFull) return `${mFull[1]}-${String(mFull[2]).padStart(2, '0')}-${String(mFull[3]).padStart(2, '0')}`;
		const mMd = String(dateStr).match(/(\d{1,2})\/(\d{1,2})/);
		if (mMd) return `${year}-${String(mMd[1]).padStart(2, '0')}-${String(mMd[2]).padStart(2, '0')}`;
		return new Date().toISOString().slice(0, 10);
	}

	// =========================================================================
	// 1. 認証モック・権限・年度管理
	// =========================================================================
	function openAuthErrorModal(reason = 'AUTH_FAILED', detail = '') {
		const titleMap = {
			NOT_ALLOWED: 'このアカウントは利用許可リスト（ホワイトリスト）に未登録です',
			INVALID_TOKEN: 'ログイン情報の検証に失敗しました（期限切れまたは不正なトークン）',
			CONFIG_MISSING: 'Googleログイン設定が未完了です',
			AUTH_FAILED: 'Googleログインを完了できませんでした'
		};
		const title = titleMap[reason] || titleMap.AUTH_FAILED;

		openModal(`
			<h2>🔐 ログイン状態の確認</h2>
			<div style="font-size:0.88rem; line-height:1.65;">
			<p><strong>${escapeHtml(title)}</strong></p>
			${detail ? `<p style="color:var(--muted);">${escapeHtml(detail)}</p>` : ''}
			<p style="color:var(--muted);">ドライブへの保存やAI解析はブロックされています。このままデモモードで続けるか、別のGoogleアカウントで再ログインしてください。</p>
			<div class="flex-row" style="margin-top:14px;">
				<button type="button" class="btn btn-primary btn-sm" id="retryGoogleLoginBtn">🔑 別のGoogleアカウントでログイン</button>
				<button type="button" class="btn btn-outline btn-sm" id="continueDemoBtn">デモモードで続ける</button>
			</div>
			</div>
		`);

		document.getElementById('retryGoogleLoginBtn')?.addEventListener('click', () => {
			closeModal();
			triggerGoogleSignIn({ promptSelect: true });
		});
		document.getElementById('continueDemoBtn')?.addEventListener('click', () => {
			STATE.isLoggedIn = false;
			STATE.isAdmin = false;
			STATE.email = '';
			STATE.idToken = '';
			STATE.authErrorReason = reason;
			closeModal();
			updateRoleVisibility();
			showToast('デモモードで継続します（保存はされません）', 'error');
		});
	}

	async function loadWorkspaceFromApi(targetYear) {
		const data = await callGasApi('getWorkspace', { year: targetYear || STATE.currentYear });
		STATE.years = Array.isArray(data.years) && data.years.length ? data.years : [String(new Date().getFullYear())];
		STATE.defaultYear = String(data.defaultYear || '');
		STATE.currentYear = String(data.currentYear || targetYear || STATE.years[STATE.years.length - 1]);
		STATE.journals = Array.isArray(data.journals) ? data.journals : [];
		STATE.summaries = Array.isArray(data.summaries) ? data.summaries : [];
		STATE.accounts = Array.isArray(data.accounts) ? data.accounts : [];
		STATE.budgets = Array.isArray(data.budgets) ? data.budgets : [];
		STATE.prevAccounts = Array.isArray(data.prevAccounts) ? data.prevAccounts : [];
		STATE.prevJournals = Array.isArray(data.prevJournals) ? data.prevJournals : [];
		renderYearSelector();
		updateRoleVisibility();
		recalculateAndRenderAll();
	}

	function triggerGoogleSignIn({ promptSelect = false } = {}) {
		if (!GIS_CONFIG.clientId || !window.google?.accounts?.id) {
			openAuthErrorModal('CONFIG_MISSING', 'GIS クライアントIDまたはスクリプトの読み込みを確認してください。');
			return;
		}

		window.google.accounts.id.initialize({
			client_id: GIS_CONFIG.clientId,
			callback: async (response) => {
			const credential = response?.credential || '';
			if (!credential) {
				openAuthErrorModal('INVALID_TOKEN', 'IDトークンを取得できませんでした。');
				return;
			}
			STATE.idToken = credential;
			try {
				const info = await callGasApi('getAccessInfo', { idToken: credential });
				if (!info?.allowed) {
				STATE.isLoggedIn = false;
				STATE.isAdmin = false;
				STATE.idToken = '';
				openAuthErrorModal('NOT_ALLOWED', info?.email ? `対象アカウント: ${info.email}` : '');
				return;
				}
				STATE.isLoggedIn = true;
				STATE.isAdmin = Boolean(info.isAdmin);
				STATE.email = String(info.email || '');
				STATE.spreadsheetId = String(info.spreadsheetId || '');
				STATE.authErrorReason = '';
				saveAuthSession_();
				updateRoleVisibility();
				STATE.journals = [];
				STATE.summaries = [];
				STATE.accounts = [];
				await loadWorkspaceFromApi(STATE.currentYear);
				showToast('Googleログインが完了しました');
			} catch (err) {
				STATE.isLoggedIn = false;
				STATE.isAdmin = false;
				STATE.idToken = '';
				openAuthErrorModal(err?.code === 'FORBIDDEN' ? 'NOT_ALLOWED' : 'INVALID_TOKEN', err?.message || '');
			}
			}
		});

		if (promptSelect) {
			window.google.accounts.id.disableAutoSelect();
		}
		window.google.accounts.id.prompt();
	}

	function setupAccountSwitchLink() {
		const btn = document.getElementById('googleLoginSwitchBtn');
		if (!btn) return;
		btn.addEventListener('click', (e) => {
			e.preventDefault();
			if (!STATE.isLoggedIn) {
			triggerGoogleSignIn({ promptSelect: false });
			return;
			}
			openModal(`
			<h2>🔄 アカウント切替 / ログアウト</h2>
			<div style="font-size:0.88rem; line-height:1.65;">
				<p>現在ログイン中: <strong>${escapeHtml(STATE.email || '認証済みユーザー')}</strong></p>
				<div class="flex-row" style="margin-top:12px;">
				<button type="button" class="btn btn-primary btn-sm" id="switchAccountBtn">別のGoogleアカウントで切替</button>
				<button type="button" class="btn btn-outline btn-sm" id="logoutBtn">ログアウト（デモモードへ）</button>
				</div>
			</div>
			<div class="flex-row" style="justify-content:flex-end; margin-top:16px;">
				<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
			</div>
			`);
			document.getElementById('switchAccountBtn')?.addEventListener('click', () => {
			closeModal();
			triggerGoogleSignIn({ promptSelect: true });
			});
			document.getElementById('logoutBtn')?.addEventListener('click', () => {
				window.google?.accounts?.id?.disableAutoSelect?.();
				clearAuthSession_();
				STATE.isLoggedIn = false;
				STATE.isAdmin = false;
				STATE.email = '';
				STATE.idToken = '';
				STATE.spreadsheetId = '';
				STATE.years = [];
				STATE.defaultYear = '';
				STATE.currentYear = String(new Date().getFullYear());
				STATE.journals = [];
				STATE.summaries = [];
				STATE.accounts = [];
				STATE.budgets = [];
				STATE.prevAccounts = [];
				STATE.prevJournals = [];
				closeModal();
				loadWorkspace(STATE.currentYear);
				showToast('デモモードに戻しました');
			});
		});
	}

	function updateRoleVisibility() {
		const demoBanner = document.getElementById('demoWarningBanner');
		const badge = document.getElementById('modeBadge');
		const statusLine = document.getElementById('accountStatusLine');
		const loginBtn = document.getElementById('googleLoginSwitchBtn');
		const demoSwitch = document.getElementById('demoViewSwitchWrap');
		const demoCompareChk = document.getElementById('chkDemoCompareToggle');
		const compareSec = document.getElementById('compareSection');
		const adminPanel = document.getElementById('adminRetrainPanel');
		const aiProvideWrap = document.getElementById('aiProvideWrap');
		const adminGuideBtn = document.getElementById('openAdminGuideBtn');
		const compareEnabled = isCompareModeEnabled();

		if (!STATE.isLoggedIn) {
			demoBanner?.classList.remove('hidden');
			if (statusLine) statusLine.textContent = '未ログイン（ブラウザ一時保持・案A静的デモ）';
			if (badge) badge.textContent = 'デモ体験モード（未ログイン・ブラウザ一時保持）';
			if (loginBtn) {
				loginBtn.textContent = '🔑 Googleログインして個人保存を使う';
				loginBtn.classList.add('btn-primary'); loginBtn.classList.remove('btn-outline');
			}
			demoSwitch?.classList.remove('hidden');
			if (demoCompareChk) demoCompareChk.checked = Boolean(STATE.demoCompareEnabled);
			const isDemoAdmin = STATE.demoRole === 'admin';
			adminPanel?.classList.toggle('hidden', !(isDemoAdmin && compareEnabled));
			aiProvideWrap?.classList.toggle('hidden', !isDemoAdmin);
			if (!compareEnabled) compareSec?.classList.add('hidden');
			if (isDemoAdmin && compareEnabled) renderDemoTrainStatus();
		} else {
			demoBanner?.classList.add('hidden');
			if (statusLine) statusLine.textContent = `ログイン中: ${STATE.email}`;
			if (loginBtn) {
				loginBtn.textContent = '🔄 ログアウト / アカウント切替';
				loginBtn.classList.add('btn-outline'); loginBtn.classList.remove('btn-primary');
			}
			demoSwitch?.classList.add('hidden');
			compareSec?.classList.add('hidden');
			adminPanel?.classList.add('hidden');
			aiProvideWrap?.classList.toggle('hidden', !STATE.isAdmin);
		}

		const showGuide = (!STATE.isLoggedIn && STATE.demoRole === 'admin') || (STATE.isLoggedIn && STATE.isAdmin);
		adminGuideBtn?.classList.toggle('hidden', !showGuide);
	}

	document.getElementById('demoRoleSelect')?.addEventListener('change', (e) => { STATE.demoRole = e.target.value; updateRoleVisibility(); });
	document.getElementById('chkDemoCompareToggle')?.addEventListener('change', (e) => { STATE.demoCompareEnabled = e.target.checked; updateRoleVisibility(); });

	function createDefaultAccounts() {
		return [
			{ category5: '借方', majorGroup: '現金・預金', minorAccount: '現金' },
			{ category5: '借方', majorGroup: '現金・預金', minorAccount: '普通預金' },
			{ category5: '借方', majorGroup: 'キャッシュレス', minorAccount: 'Suica / 交通系IC' },
			{ category5: '借方', majorGroup: 'キャッシュレス', minorAccount: 'PayPay / QR決済' },
			{ category5: '借方', majorGroup: 'その他', minorAccount: '立替費' },
			{ category5: '貸方', majorGroup: '未払金', minorAccount: 'クレジットカード未払金' },
			{ category5: '純資産', majorGroup: '前年繰越', minorAccount: '繰越' },
			{ category5: '純資産', majorGroup: 'その他資産', minorAccount: '現金過不足' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '食費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '外食費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '日用品' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '交通費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '通信費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '水道光熱費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '家賃' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '医療費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '服飾費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '娯楽費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '交際費' },
			{ category5: '費用', majorGroup: '支出', minorAccount: '習い事・勉強費' },
			{ category5: '費用', majorGroup: '税金', minorAccount: '社会保険料・税金' },
			{ category5: '収益', majorGroup: '収入', minorAccount: '給与・事業収入' },
			{ category5: '収益', majorGroup: 'その他収入', minorAccount: '受取利息・その他利益' }
		];
	}

	function createDefaultSummaries() {
		return [
			{ no: 1, name: '日常支出', description: '', totalAmount: '', accountType: '', taxReturn: '-', ratio: '-', note: '' },
			{ no: 2, name: '小売店', description: 'スーパー・ドラッグストア・100均等', totalAmount: '¥0', accountType: '', taxReturn: '-', ratio: '-', note: '科目は食費/日用品から選択' },
			{ no: 3, name: '外食費', description: '飲食店・カフェ・テイクアウト', totalAmount: '¥0', accountType: '外食費', taxReturn: '-', ratio: '-', note: '' },
			{ no: 4, name: '交通費', description: '電車・バス・駐車場', totalAmount: '¥0', accountType: '交通費', taxReturn: '-', ratio: '-', note: '' },
			{ no: 5, name: '医療費', description: '病院・歯科・薬局', totalAmount: '¥0', accountType: '医療費', taxReturn: '〇', ratio: '100%', note: '' },
			{ no: 6, name: '勉強費用', description: '書籍・資格受験料・講座', totalAmount: '¥0', accountType: '習い事・勉強費', taxReturn: '-', ratio: '-', note: '' }
		];
	}

	function createDemoSampleJournals(year) {
		const y = String(year || new Date().getFullYear());
		const dows = ['日', '月', '火', '水', '木', '金', '土'];
		const items = [];
		let seq = 1;

		const pushEntry = (month, day, debitAcc, creditAcc, amount, summary, note, tax = '-', ratio = '-') => {
			const mm = String(month).padStart(2, '0');
			const dd = String(day).padStart(2, '0');
			const dt = new Date(Number(y), month - 1, day);
			const dow = dows[dt.getDay()];
			items.push({
				id: `DEMO_${y}_${seq++}`,
				rawDate: `${y}-${mm}-${dd}`,
				date: `${mm}/${dd} (${dow})`,
				debitAccount: debitAcc,
				debitAmount: amount,
				creditAccount: creditAcc,
				creditAmount: amount,
				installment: '-',
				revolving: '-',
				skip: '-',
				taxReturn: tax,
				ratio,
				summary,
				note
			});
		};

		const expenseSpecs = [
			{ acc: '食費', sum: '小売店', notes: ['ヤオコー', 'ライフ', 'サミット'], min: 1200, max: 5200 },
			{ acc: '外食費', sum: '外食費', notes: ['サイゼリヤ', 'ドトール', '松屋'], min: 700, max: 3200 },
			{ acc: '日用品', sum: '小売店', notes: ['ウエルシア', 'セリア', 'マツキヨ'], min: 600, max: 3500 },
			{ acc: '交通費', sum: '交通費', notes: ['JR東日本', '西武鉄道', 'コインP'], min: 300, max: 2400 },
			{ acc: '通信費', sum: '日常支出', notes: ['楽天モバイル', '光回線'], min: 2500, max: 6500 },
			{ acc: '水道光熱費', sum: '日常支出', notes: ['東京電力', '東京ガス', '水道局'], min: 3000, max: 9800 },
			{ acc: '医療費', sum: '医療費', notes: ['調剤薬局', '内科クリニック'], min: 800, max: 4500, tax: '〇', ratio: '100%' },
			{ acc: '服飾費', sum: '小売店', notes: ['ユニクロ', 'GU'], min: 2000, max: 7800 },
			{ acc: '娯楽費', sum: '日常支出', notes: ['映画館', '書店'], min: 1200, max: 4000 },
			{ acc: '交際費', sum: '外食費', notes: ['会食', '手土産'], min: 2500, max: 6000 },
			{ acc: '習い事・勉強費', sum: '勉強費用', notes: ['技術書', 'オンライン講座'], min: 1500, max: 5500 }
		];

		// 12か月分：毎月 給与収入 320,000円 ＋ 支出約22〜25件（合計 約140,000〜180,000円/月）で通年黒字を維持
		for (let m = 1; m <= 12; m++) {
			pushEntry(m, 25, '普通預金', '給与・事業収入', 320000, '-', '給与振込');
			pushEntry(m, 5, '普通預金', '受取利息・その他利益', 350, '-', '利息入金');
			pushEntry(m, 27, '家賃', '普通預金', 82000, '日常支出', '住宅賃料');
			pushEntry(m, 10, '社会保険料・税金', '普通預金', 42000, '日常支出', '住民税・社保', '〇', '100%');

			for (let k = 0; k < 21; k++) {
				const spec = expenseSpecs[(m * 7 + k) % expenseSpecs.length];
				const day = Math.min(28, 1 + ((k * 4 + m) % 27));
				const amt = spec.min + (((m * 31 + k * 97) % (spec.max - spec.min + 1)));
				const credit = (k % 3 === 0) ? '現金' : (k % 3 === 1 ? 'クレジットカード未払金' : 'PayPay / QR決済');
				const note = spec.notes[k % spec.notes.length];
				pushEntry(m, day, spec.acc, credit, Math.round(amt / 10) * 10, spec.sum, note, spec.tax || '-', spec.ratio || '-');
			}
		}

		// 300件に調整（12 * 25 = 300件）
		return items.slice(0, 300);
	}

	function loadWorkspace(targetYear) {
		const curY = String(targetYear || STATE.currentYear || new Date().getFullYear());
		if (!STATE.years.includes(curY)) STATE.years.push(curY);
		STATE.years.sort();
		STATE.currentYear = curY;
		if (!STATE.defaultYear) STATE.defaultYear = curY;
		if (STATE.accounts.length === 0) STATE.accounts = createDefaultAccounts();
		if (STATE.summaries.length === 0) STATE.summaries = createDefaultSummaries();
		if (!STATE.isLoggedIn && STATE.journals.length === 0) {
			STATE.journals = createDemoSampleJournals(curY);
		}
		renderYearSelector();
		updateRoleVisibility();
		recalculateAndRenderAll();
	}

	function renderYearSelector() {
		const sel = document.getElementById('yearSelect');
		if (!sel) return;
		sel.innerHTML = STATE.years.map((y) => `<option value="${y}" ${y === STATE.currentYear ? 'selected' : ''}>${y}年${y === STATE.defaultYear ? ' ★デフォルト' : ''}</option>`).join('');
		document.querySelectorAll('.lbl-year').forEach((el) => { el.textContent = STATE.currentYear; });
		const isDefault = STATE.currentYear === STATE.defaultYear;
		document.getElementById('defaultYearBadge')?.classList.toggle('hidden', !isDefault);
		document.getElementById('setDefaultYearBtn')?.classList.toggle('hidden', isDefault);
	}

	document.getElementById('yearSelect')?.addEventListener('change', async (e) => {
		const targetYear = e.target.value;
		if (STATE.isLoggedIn) {
			try {
				await loadWorkspaceFromApi(targetYear);
				saveAuthSession_();
			} catch (err) {
				showToast(err?.message || '年度データの読込に失敗しました', 'error');
			}
		} else {
			loadWorkspace(targetYear);
		}
	});
	document.getElementById('setDefaultYearBtn')?.addEventListener('click', () => { STATE.defaultYear = STATE.currentYear; renderYearSelector(); showToast(`★ ${STATE.currentYear}年をデフォルトに設定しました`); });
	document.getElementById('deleteYearBtn')?.addEventListener('click', () => {
		if (!confirm(`【${STATE.currentYear}年度】のデータを削除しますか？`)) return;
		STATE.years = STATE.years.filter((yr) => yr !== STATE.currentYear);
		if (STATE.years.length === 0) STATE.years = [String(new Date().getFullYear())];
		STATE.currentYear = STATE.years[STATE.years.length - 1];
		STATE.journals = []; STATE.budgets = [];
		renderYearSelector(); recalculateAndRenderAll(); showToast('削除しました');
	});
	function hasExistingMasterOrData_() {
		return (
			(Array.isArray(STATE.journals) && STATE.journals.length > 0) ||
			(Array.isArray(STATE.summaries) && STATE.summaries.length > 0) ||
			(Array.isArray(STATE.accounts) && STATE.accounts.length > 0)
		);
	}

	async function applyInitialTemplateWithConfirm_() {
		const isPopulated = hasExistingMasterOrData_();
		const msg = isPopulated
			? `【${STATE.currentYear}年度】には既存データがあります。摘要・勘定科目の初期テンプレートで上書きセットしますか？`
			: `【${STATE.currentYear}年度】は空の状態です。摘要・勘定科目の初期テンプレートをセットしますか？`;
		if (!confirm(msg)) return;

		const defaultAccounts = createDefaultAccounts();
		const defaultSummaries = createDefaultSummaries();
		STATE.accounts = defaultAccounts;
		STATE.summaries = defaultSummaries;
		recalculateAndRenderAll();

		if (STATE.isLoggedIn) {
			try {
				await callGasApi('saveAccounts', { year: STATE.currentYear, payload: { list: defaultAccounts } });
				await callGasApi('saveSummaries', { year: STATE.currentYear, payload: { list: defaultSummaries } });
				showToast(`【${STATE.currentYear}年度】に初期テンプレートを保存しました`);
			} catch (err) {
				showToast(err?.message || '初期テンプレートの保存に失敗しました', 'error');
			}
		} else {
			showToast(`【${STATE.currentYear}年度】に初期テンプレートをセットしました（デモ）`);
		}
	}

	document.getElementById('addYearBtn')?.addEventListener('click', async () => {
		const inputY = prompt('追加する対象年度（4桁の西暦）:', String(Number(STATE.currentYear) + 1));
		if (!inputY || !/^\d{4}$/.test(inputY.trim())) return;
		const y = inputY.trim();
		if (!STATE.years.includes(y)) STATE.years.push(y);
		STATE.years.sort();
		STATE.currentYear = y;
		STATE.journals = [];
		STATE.summaries = [];
		STATE.accounts = [];
		STATE.budgets = [];
		renderYearSelector();
		updateRoleVisibility();
		recalculateAndRenderAll();
		if (STATE.isLoggedIn) {
			try {
				await loadWorkspaceFromApi(y);
				showToast(`【${y}年度】の空シートを用意しました`);
			} catch (err) {
				showToast(err?.message || '年度追加に失敗しました', 'error');
			}
		} else {
			showToast(`【${y}年度】を空で追加しました（デモ）`);
		}
	});

	document.getElementById('setInitTemplateBtn')?.addEventListener('click', applyInitialTemplateWithConfirm_);
	document.getElementById('initDefaultMasterBtn')?.addEventListener('click', applyInitialTemplateWithConfirm_);
	document.getElementById('carryoverMasterBtn')?.addEventListener('click', () => {
		STATE.accounts = createDefaultAccounts(); STATE.summaries = createDefaultSummaries();
		recalculateAndRenderAll(); showToast('初期マスタを適用しました');
	});

	document.querySelectorAll('.nav-tab').forEach((btn) => {
		btn.addEventListener('click', () => {
			document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
			document.querySelectorAll('.tab-content').forEach((c) => c.classList.add('hidden'));
			btn.classList.add('active');
			document.getElementById('tab-' + btn.dataset.tab)?.classList.remove('hidden');
		});
	});

	// =========================================================================
	// 2. 複式簿記・試算表・B/S・P/L・摘要
	// =========================================================================
	function computeTrialBalance(journals, accountMaster) {
		const debitMap = {}, creditMap = {};
		journals.forEach((j) => {
			const dAcc = String(j.debitAccount || '').trim(), cAcc = String(j.creditAccount || '').trim();
			const dAmt = parseYen(j.debitAmount), cAmt = parseYen(j.creditAmount || j.debitAmount);
			if (dAcc) debitMap[dAcc] = (debitMap[dAcc] || 0) + dAmt;
			if (cAcc) creditMap[cAcc] = (creditMap[cAcc] || 0) + cAmt;
		});
		const known = new Set();
		const rows = accountMaster.map((m) => {
			const name = String(m.minorAccount || '').trim(); known.add(name);
			const dTot = debitMap[name] || 0, cTot = creditMap[name] || 0, cat = String(m.category5 || '').trim();
			const bal = (cat === '貸方' || cat === '収益' || cat === '純資産') ? (cTot - dTot) : (dTot - cTot);
			return { category5: cat, majorGroup: String(m.majorGroup || '').trim(), minorAccount: name, debitTotal: dTot, creditTotal: cTot, balance: bal };
		});
		Object.keys({ ...debitMap, ...creditMap }).forEach((name) => {
			if (!known.has(name) && name) {
				const dTot = debitMap[name] || 0, cTot = creditMap[name] || 0;
				rows.push({ category5: '-', majorGroup: 'その他', minorAccount: name, debitTotal: dTot, creditTotal: cTot, balance: dTot - cTot });
			}
		});
		return rows;
	}

	function recalculateAndRenderAll() {
		renderAccountDatalist(); renderSummaryDropdown(); renderJournalTable(); renderSummaryTable();
		const tbRows = computeTrialBalance(STATE.journals, STATE.accounts);
		renderTrialTable(tbRows);
		renderFinancialStatements(tbRows, computeTrialBalance(STATE.prevJournals, STATE.prevAccounts));
		renderBudgetStatus();
	}

	function renderAccountDatalist() {
		const dl = document.getElementById('accountDatalist');
		if (!dl) return;
		dl.innerHTML = Array.from(new Set(STATE.accounts.map((a) => a.minorAccount).filter(Boolean))).map((n) => `<option value="${escapeHtml(n)}">`).join('');
	}

	function renderSummaryDropdown() {
		const sel = document.getElementById('fSummarySelect');
		if (!sel) return;
		let html = '<option value="">-- 摘要マスタから選択 --</option>', open = false;
		STATE.summaries.forEach((s) => {
			const isHeader = !String(s.description || '').trim() && !String(s.totalAmount || '').trim();
			if (isHeader) { if (open) html += '</optgroup>'; html += `<optgroup label="${escapeHtml(s.name)}">`; open = true; }
			else html += `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}${s.accountType ? ' [' + escapeHtml(s.accountType) + ']' : ''}</option>`;
		});
		if (open) html += '</optgroup>';
		sel.innerHTML = html;
	}

	document.getElementById('fSummarySelect')?.addEventListener('change', (e) => {
		const val = e.target.value; if (!val) return;
		document.getElementById('fSummaryText').value = val;
		const found = STATE.summaries.find((s) => s.name === val);
		if (found) {
			if (found.accountType && found.accountType !== '-') document.getElementById('fDebitAccount').value = found.accountType;
			if (found.taxReturn) document.getElementById('fTaxReturn').value = found.taxReturn === '〇' ? '〇' : '-';
			if (found.ratio) document.getElementById('fRatio').value = found.ratio;
		}
	});

function applyAutoCompleteFromStore(storeText, { skipCredit = false } = {}) {
		const q = String(storeText || '').trim().toLowerCase();
		if (q.length < 2) return;
		for (let i = STATE.journals.length - 1; i >= 0; i--) {
			const j = STATE.journals[i], note = String(j.note || '').trim().toLowerCase();
			if (note && (note === q || note.includes(q) || q.includes(note))) {
				if (j.debitAccount) document.getElementById('fDebitAccount').value = j.debitAccount;
				if (!skipCredit && j.creditAccount) document.getElementById('fCreditAccount').value = j.creditAccount;
				if (j.summary) {
					document.getElementById('fSummaryText').value = j.summary;
					document.getElementById('fSummarySelect').value = j.summary;
				}
				if (j.taxReturn) document.getElementById('fTaxReturn').value = j.taxReturn === '〇' ? '〇' : '-';
				if (j.ratio) document.getElementById('fRatio').value = j.ratio;
				showToast(`💡 過去の「${j.note}」の科目・摘要を自動セットしました`);
				return;
			}
		}
	}
	document.getElementById('fNote')?.addEventListener('change', (e) => applyAutoCompleteFromStore(e.target.value));

	// =========================================================================
	// 3. 画像プレビュー・デモ解析
	// =========================================================================
	document.getElementById('chkPreviewToggle')?.addEventListener('change', (e) => {
		const show = e.target.checked && Boolean(STATE.currentPreviewDataUrl);
		document.getElementById('previewPane')?.classList.toggle('hidden', !show);
		document.getElementById('verifyLayout')?.classList.toggle('no-preview', !show);
	});

	function handleImageUpload(file) {
		if (!file) return;
		const r = new FileReader();
		r.onload = (ev) => {
			STATE.currentPreviewDataUrl = ev.target.result;
			document.getElementById('receiptPreviewImg').src = STATE.currentPreviewDataUrl;
			const show = document.getElementById('chkPreviewToggle').checked;
			document.getElementById('previewPane')?.classList.toggle('hidden', !show);
			document.getElementById('verifyLayout')?.classList.toggle('no-preview', !show);
		};
		r.readAsDataURL(file);

		const today = new Date().toISOString().slice(0, 10);
		document.getElementById('analyzeStatusText').textContent = '✅ デモ解析完了（案A：API連携は案Bで接続）';
		const wb = document.getElementById('warningBanner');
		if (wb) { wb.textContent = 'ℹ️ 案A（静的デモ）のためサンプル値をセットしています。'; wb.classList.remove('hidden'); }
		if (isCompareModeEnabled()) {
			document.getElementById('compareSection')?.classList.remove('hidden');
			document.getElementById('beforeDate').textContent = '不明'; document.getElementById('beforeStore').textContent = 'サンプル店舗'; document.getElementById('beforeAmount').textContent = '¥100';
			document.getElementById('afterDate').textContent = today; document.getElementById('afterStore').textContent = 'サンプル店舗'; document.getElementById('afterAmount').textContent = '¥1,280';
		}
		document.getElementById('fDate').value = today;
		document.getElementById('fAmount').value = 1280;
		document.getElementById('fNote').value = 'サンプル店舗';
		const keepCredit = document.getElementById('chkKeepCreditAfterSave')?.checked ?? false;
		if (!keepCredit) {
			document.getElementById('fCreditAccount').value = '';
		}
		applyAutoCompleteFromStore('サンプル店舗', { skipCredit: !keepCredit });
	}
	document.getElementById('cameraInput')?.addEventListener('change', (e) => handleImageUpload(e.target.files[0]));
	document.getElementById('fileInput')?.addEventListener('change', (e) => handleImageUpload(e.target.files[0]));

	// =========================================================================
	// 4. 仕訳帳操作・フィルタ・ソート
	// =========================================================================
	const fDateEl = document.getElementById('fDate');
	if (fDateEl) fDateEl.value = new Date().toISOString().slice(0, 10);

	function resetEntryForm({ keepCreditAccount = false, showNotice = false } = {}) {
		const prevCredit = keepCreditAccount ? document.getElementById('fCreditAccount').value : '';
		document.getElementById('editJournalId').value = '';
		document.getElementById('entryFormTitle').textContent = '📝 仕訳記帳（AIレシート読取 / 手入力）';
		document.getElementById('saveJournalBtn').textContent = '💾 仕訳帳へ確定・記帳する';
		document.getElementById('fDate').value = new Date().toISOString().slice(0, 10);
		document.getElementById('fDebitAccount').value = '';
		document.getElementById('fAmount').value = '';
		document.getElementById('fCreditAccount').value = prevCredit;
		document.getElementById('fSummarySelect').value = '';
		document.getElementById('fSummaryText').value = '';
		document.getElementById('fNote').value = '';
		document.getElementById('fTaxReturn').value = '-';
		document.getElementById('fRatio').value = '-';
		document.getElementById('fInstallment').value = '-';
		document.getElementById('fRevolving').value = '-';
		document.getElementById('fSkip').value = '-';
		document.getElementById('cameraInput').value = '';
		document.getElementById('fileInput').value = '';
		STATE.currentPreviewDataUrl = '';
		STATE.currentOcrTokens = [];
		document.getElementById('receiptPreviewImg')?.removeAttribute('src');
		document.getElementById('previewPane')?.classList.add('hidden');
		document.getElementById('verifyLayout')?.classList.add('no-preview');
		document.getElementById('analyzeStatusText').textContent = '';
		document.getElementById('warningBanner')?.classList.add('hidden');
		document.getElementById('compareSection')?.classList.add('hidden');
		if (showNotice) showToast('入力内容をクリアしました');
	}

	document.getElementById('resetEntryFormBtn')?.addEventListener('click', () => resetEntryForm({ keepCreditAccount: false, showNotice: true }));
	document.querySelectorAll('.opt-field').forEach((el) => el.classList.add('hidden'));
	document.getElementById('chkShowOptCols')?.addEventListener('change', (e) => {
		const show = e.target.checked;
		document.querySelectorAll('.opt-col').forEach((el) => el.classList.toggle('hide-col', !show));
		document.querySelectorAll('.opt-field').forEach((el) => el.classList.toggle('hidden', !show));
	});

document.getElementById('saveJournalBtn')?.addEventListener('click', async () => {
		const rawDate = document.getElementById('fDate').value;
		const debitAccount = document.getElementById('fDebitAccount').value.trim();
		const creditAccount = document.getElementById('fCreditAccount').value.trim();
		const amount = Number(document.getElementById('fAmount').value);
		const summary = document.getElementById('fSummaryText').value.trim() || document.getElementById('fSummarySelect').value;
		const note = document.getElementById('fNote').value.trim();
		if (!rawDate || !debitAccount || !creditAccount || Number.isNaN(amount) || amount < 0) {
			showToast('日付・借方科目・金額・貸方科目を正しく入力してください。', 'error'); return;
		}
		const entry = {
			id: document.getElementById('editJournalId').value || '',
			rawDate, date: formatDateWithDow(rawDate), debitAccount, debitAmount: amount, creditAccount, creditAmount: amount,
			installment: document.getElementById('fInstallment').value.trim() || '-',
			revolving: document.getElementById('fRevolving').value.trim() || '-',
			skip: document.getElementById('fSkip').value.trim() || '-',
			taxReturn: document.getElementById('fTaxReturn').value || '-',
			ratio: document.getElementById('fRatio').value.trim() || '-',
			summary: summary || '-', note
		};
		const keepCredit = document.getElementById('chkKeepCreditAfterSave')?.checked ?? false;
		const provideAiData = Boolean(document.getElementById('chkProvideData')?.checked);
		const ocrTokens = Array.isArray(STATE.currentOcrTokens) ? STATE.currentOcrTokens : [];

		if (!STATE.isLoggedIn) {
			const localEntry = { ...entry, id: entry.id || ('LOCAL_' + Date.now()) };
			const idx = STATE.journals.findIndex((x) => x.id === localEntry.id);
			if (idx !== -1) STATE.journals[idx] = localEntry; else STATE.journals.push(localEntry);
			resetEntryForm({ keepCreditAccount: keepCredit, showNotice: false });
			recalculateAndRenderAll();
			showToast('✅ 仕訳を反映しました（デモ）');
			return;
		}

		try {
			const res = await callGasApi('saveJournal', {
				year: STATE.currentYear,
				payload: { entry, provideAiData, ocrTokens }
			});
			resetEntryForm({ keepCreditAccount: keepCredit, showNotice: false });
			await loadWorkspaceFromApi(STATE.currentYear);
			showToast(res?.message || '✅ 仕訳帳へ保存しました');
		} catch (err) {
			showToast(err?.message || '仕訳の保存に失敗しました', 'error');
		}
	});

	function getFilteredAndSortedJournals() {
		const fDate = (document.getElementById('fltDate')?.value || '').trim().toLowerCase();
		const fDebit = (document.getElementById('fltDebit')?.value || '').trim().toLowerCase();
		const fCredit = (document.getElementById('fltCredit')?.value || '').trim().toLowerCase();
		const fSum = (document.getElementById('fltSummary')?.value || '').trim().toLowerCase();
		const fNote = (document.getElementById('fltNote')?.value || '').trim().toLowerCase();
		const fTax = document.getElementById('fltTax')?.value || '';
		const sort = document.getElementById('sortOrderSelect')?.value || 'desc';

		const list = STATE.journals.filter((j) => {
			if (fDate && !String(j.date).toLowerCase().includes(fDate)) return false;
			if (fDebit && !String(j.debitAccount).toLowerCase().includes(fDebit)) return false;
			if (fCredit && !String(j.creditAccount).toLowerCase().includes(fCredit)) return false;
			if (fSum && !String(j.summary).toLowerCase().includes(fSum)) return false;
			if (fNote && !String(j.note).toLowerCase().includes(fNote)) return false;
			if (fTax && String(j.taxReturn) !== fTax) return false;
			return true;
		});

		const st = TABLE_SORT_STATE.journalTable;
		if (st && st.key) {
			const k = st.key, mult = st.dir === 'asc' ? 1 : -1;
			list.sort((a, b) => {
				if (k === 'debitAmount' || k === 'creditAmount') {
					return (parseYen(a[k]) - parseYen(b[k])) * mult;
				}
				return String(a[k] ?? '').localeCompare(String(b[k] ?? ''), 'ja', { numeric: true }) * mult;
			});
		} else if (sort === 'desc') list.reverse();
		else if (sort === 'amt_desc') list.sort((a, b) => parseYen(b.debitAmount) - parseYen(a.debitAmount));
		else if (sort === 'amt_asc') list.sort((a, b) => parseYen(a.debitAmount) - parseYen(b.debitAmount));
		return list;
	}

	['fltDate', 'fltDebit', 'fltCredit', 'fltSummary', 'fltNote', 'fltTax', 'sortOrderSelect'].forEach((id) => {
		const el = document.getElementById(id);
		el?.addEventListener('input', renderJournalTable);
		el?.addEventListener('change', renderJournalTable);
	});
	document.getElementById('sortOrderSelect')?.addEventListener('change', () => {
		TABLE_SORT_STATE.journalTable = { key: '', dir: 'asc' };
		updateTableSortIndicators('journalTable');
	});

	function renderJournalTable() {
		const tbody = document.getElementById('journalTableBody');
		if (!tbody) return;
		const showOpt = document.getElementById('chkShowOptCols')?.checked;
		const optCls = showOpt ? 'opt-col' : 'opt-col hide-col';
		const rows = getFilteredAndSortedJournals();
		document.getElementById('journalCountLabel').textContent = rows.length;
		document.getElementById('journalFilteredSumLabel').textContent = formatYen(rows.reduce((a, j) => a + parseYen(j.debitAmount), 0));

		if (rows.length === 0) {
			tbody.innerHTML = '<tr><td colspan="14" style="text-align:center; color:var(--muted); padding:20px;">該当する仕訳データがありません</td></tr>';
			updateSelectedJournalCount(); return;
		}

		tbody.innerHTML = rows.map((j) => {
			const dAmt = formatYen(parseYen(j.debitAmount)), cAmt = formatYen(parseYen(j.creditAmount || j.debitAmount));
			const noteText = j.note || '', sub = noteText ? `${noteText}（${j.creditAccount || '-'}）` : (j.creditAccount || '-');
			return `
				<tr>
					<td class="m-show-check" style="text-align:center;"><input type="checkbox" class="journal-row-chk" value="${escapeHtml(j.id)}"></td>
					<td class="cell-ellipsis-sm m-show-date" data-label="日付" data-fulltext="${escapeHtml(j.date || '')}">${escapeHtml(j.date)}</td>
					<td class="cell-ellipsis m-show-debit" data-label="借方科目" data-fulltext="${escapeHtml(j.debitAccount || '')}"><strong>${escapeHtml(j.debitAccount)}</strong></td>
					<td class="num cell-ellipsis-sm m-show-amt" data-label="借方金額" data-fulltext="${escapeHtml(dAmt)}">${dAmt}</td>
					<td class="cell-ellipsis" data-label="貸方科目" data-fulltext="${escapeHtml(j.creditAccount || '')}">${escapeHtml(j.creditAccount)}</td>
					<td class="num cell-ellipsis-sm" data-label="貸方金額" data-fulltext="${escapeHtml(cAmt)}">${cAmt}</td>
					<td class="${optCls} cell-ellipsis-xs" data-label="分割" data-fulltext="${escapeHtml(j.installment || '-')}">${escapeHtml(j.installment || '-')}</td>
					<td class="${optCls} cell-ellipsis-xs" data-label="リボ" data-fulltext="${escapeHtml(j.revolving || '-')}">${escapeHtml(j.revolving || '-')}</td>
					<td class="${optCls} cell-ellipsis-xs" data-label="Skip" data-fulltext="${escapeHtml(j.skip || '-')}">${escapeHtml(j.skip || '-')}</td>
					<td class="cell-ellipsis-xs" data-label="確定申告" data-fulltext="${escapeHtml(j.taxReturn || '-')}">${escapeHtml(j.taxReturn || '-')}</td>
					<td class="cell-ellipsis-xs" data-label="率" data-fulltext="${escapeHtml(j.ratio || '-')}">${escapeHtml(j.ratio || '-')}</td>
					<td class="cell-ellipsis" data-label="摘要" data-fulltext="${escapeHtml(j.summary || '-')}">${escapeHtml(j.summary || '-')}</td>
					<td class="cell-ellipsis-wide" data-label="備考" data-fulltext="${escapeHtml(noteText)}">${escapeHtml(noteText)}</td>
					<td class="m-only-sub" data-label="備考（貸方科目）" data-fulltext="${escapeHtml(sub)}">${escapeHtml(sub)}</td>
					<td class="m-show-actions">
						<button type="button" class="btn btn-outline btn-sm m-only-detail" data-action="detail" data-id="${escapeHtml(j.id)}">詳細</button>
						<button type="button" class="btn btn-outline btn-sm" data-action="reverse" data-id="${escapeHtml(j.id)}">反転起票</button>
					</td>
				</tr>
			`;
		}).join('');
		updateSelectedJournalCount(); updateTableSortIndicators('journalTable'); applySavedColWidthsFor(document.getElementById('journalTable'));
	}

	function editJournalRow(id) {
		const j = STATE.journals.find((x) => String(x.id) === String(id)); if (!j) return;
		document.getElementById('editJournalId').value = j.id;
		document.getElementById('entryFormTitle').textContent = '✏️ 仕訳の編集モード';
		document.getElementById('fDate').value = toIsoDateInput(j.date, STATE.currentYear);
		document.getElementById('fDebitAccount').value = j.debitAccount;
		document.getElementById('fAmount').value = parseYen(j.debitAmount);
		document.getElementById('fCreditAccount').value = j.creditAccount;
		document.getElementById('fSummaryText').value = j.summary;
		document.getElementById('fNote').value = j.note;
		document.getElementById('fTaxReturn').value = j.taxReturn === '〇' ? '〇' : '-';
		document.getElementById('fRatio').value = j.ratio || '-';
		document.getElementById('saveJournalBtn').textContent = '💾 変更を上書き保存する';
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}

	function reverseJournalRow(id) {
		const j = STATE.journals.find((x) => String(x.id) === String(id)); if (!j) return;
		document.getElementById('editJournalId').value = '';
		document.getElementById('entryFormTitle').textContent = '🔄 立替精算・反転起票モード（借方・貸方入替済）';
		document.getElementById('fDate').value = new Date().toISOString().slice(0, 10);
		document.getElementById('fDebitAccount').value = '現金';
		document.getElementById('fCreditAccount').value = j.debitAccount;
		document.getElementById('fAmount').value = parseYen(j.debitAmount);
		document.getElementById('fSummaryText').value = j.summary;
		document.getElementById('fNote').value = '立替精算: ' + (j.note || '');
		document.getElementById('saveJournalBtn').textContent = '💾 反転仕訳を記帳する';
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}

	function updateSelectedJournalCount() {
		const el = document.getElementById('selectedJournalCount');
		if (el) el.textContent = document.querySelectorAll('.journal-row-chk:checked').length;
	}
	document.getElementById('journalTableBody')?.addEventListener('change', (e) => { if (e.target.classList.contains('journal-row-chk')) updateSelectedJournalCount(); });
	document.getElementById('journalTableBody')?.addEventListener('click', (e) => {
		const btn = e.target.closest('button[data-action]'); if (!btn) return;
		if (btn.dataset.action === 'detail') openJournalDetailModal(btn.dataset.id);
		if (btn.dataset.action === 'reverse') reverseJournalRow(btn.dataset.id);
	});
	document.getElementById('editSelectedJournalBtn')?.addEventListener('click', () => {
		const checked = Array.from(document.querySelectorAll('.journal-row-chk:checked'));
		if (checked.length === 0) {
			showToast('編集する仕訳に1件だけチェックを入れてください。', 'error');
			return;
		}
		if (checked.length > 1) {
			showToast('編集できるのは1件だけです。チェックを1件だけにしてください。', 'error');
			return;
		}
		editJournalRow(checked[0].value);
	});
	document.getElementById('deleteSelectedJournalsBtn')?.addEventListener('click', async () => {
		const ids = Array.from(document.querySelectorAll('.journal-row-chk:checked')).map((el) => String(el.value));
		if (ids.length === 0) { showToast('削除する仕訳にチェックを入れてください。', 'error'); return; }
		if (!confirm(`選択した ${ids.length} 件を削除しますか？`)) return;
		if (!STATE.isLoggedIn) {
			const idSet = new Set(ids);
			STATE.journals = STATE.journals.filter((x) => !idSet.has(String(x.id)));
			recalculateAndRenderAll(); showToast(`${ids.length}件を削除しました`);
			return;
		}
		try {
			await callGasApi('deleteJournals', { year: STATE.currentYear, payload: { idsToDelete: ids } });
			await loadWorkspaceFromApi(STATE.currentYear);
			showToast(`${ids.length}件を削除しました`);
		} catch (err) {
			showToast(err?.message || '削除に失敗しました', 'error');
		}
	});
	document.getElementById('clearJournalsOnlyBtn')?.addEventListener('click', async () => {
		if (!confirm(`【${STATE.currentYear}年度】の仕訳帳をすべて削除しますか？`)) return;
		if (!STATE.isLoggedIn) {
			STATE.journals = []; recalculateAndRenderAll(); showToast('仕訳帳をクリアしました');
			return;
		}
		try {
			await callGasApi('clearSheet', { year: STATE.currentYear });
			await loadWorkspaceFromApi(STATE.currentYear);
			showToast('仕訳帳をクリアしました');
		} catch (err) {
			showToast(err?.message || 'クリアに失敗しました', 'error');
		}
	});
	document.getElementById('clearSummariesOnlyBtn')?.addEventListener('click', () => {
		if (!confirm(`【${STATE.currentYear}年度】の摘要データをすべて削除しますか？`)) return;
		STATE.summaries = [];
		recalculateAndRenderAll();
		showToast('摘要データをクリアしました');
	});

	document.getElementById('clearAccountsOnlyBtn')?.addEventListener('click', () => {
		if (!confirm(`【${STATE.currentYear}年度】の勘定科目（試算表）データをすべて削除しますか？`)) return;
		STATE.accounts = [];
		recalculateAndRenderAll();
		showToast('試算表（勘定科目）データをクリアしました');
	});
	document.getElementById('reloadGssBtn')?.addEventListener('click', async () => {
		if (!STATE.isLoggedIn) { recalculateAndRenderAll(); showToast('再描画しました'); return; }
		try {
			await loadWorkspaceFromApi(STATE.currentYear);
			showToast('スプレッドシートから再読込しました');
		} catch (err) {
			showToast(err?.message || '再読込に失敗しました', 'error');
		}
	});
	// =========================================================================
	// 5. 摘要・試算表・B/S・P/L
	// =========================================================================
	function getFilteredSummaries_() {
		const qName = (document.getElementById('fltSummaryName')?.value || '').trim().toLowerCase();
		const qAcc = (document.getElementById('fltSummaryAcc')?.value || '').trim().toLowerCase();
		const qTax = document.getElementById('fltSummaryTax')?.value || '';
		const sumTotals = {};
		STATE.journals.forEach((j) => { const s = String(j.summary || '').trim(); if (s) sumTotals[s] = (sumTotals[s] || 0) + parseYen(j.debitAmount); });
		return STATE.summaries.map((s, idx) => {
			const isHeader = !String(s.description || '').trim() && !String(s.totalAmount || '').trim();
			return { ...s, _no: idx + 1, _isHeader: isHeader, _totalNum: isHeader ? null : (sumTotals[s.name] || 0) };
		}).filter((s) => (!qName || `${s.name} ${s.description}`.toLowerCase().includes(qName)) && (!qAcc || String(s.accountType || '').toLowerCase().includes(qAcc)) && (!qTax || String(s.taxReturn || '-') === qTax));
	}

	function renderSummaryTable() {
		const tbody = document.getElementById('summaryTableBody'); if (!tbody) return;
		const rows = getFilteredSummaries_();
		document.getElementById('summaryCountLabel').textContent = rows.length;
		document.getElementById('summaryFilteredSumLabel').textContent = formatYen(rows.reduce((a, r) => a + (r._isHeader ? 0 : (r._totalNum || 0)), 0));
		if (rows.length === 0) { tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:20px;">該当なし</td></tr>'; return; }
		tbody.innerHTML = rows.map((s) => {
			const totalVal = s._isHeader ? '' : formatYen(s._totalNum || 0), subText = s._isHeader ? '' : (s.accountType || '-');
			return `<tr class="${s._isHeader ? 'group-header-row' : ''}"><td class="cell-ellipsis-xs m-sum-no" data-label="No." data-fulltext="${s._no}">${s._no}</td><td class="cell-ellipsis m-sum-sub" data-label="摘要名" data-fulltext="${escapeHtml(s.name || '')}">${escapeHtml(s.name || '')}</td><td class="cell-ellipsis-wide" data-label="説明" data-fulltext="${escapeHtml(s.description || '')}">${escapeHtml(s.description || '')}</td><td class="num cell-ellipsis-sm m-sum-total" data-label="合計額" ${totalVal ? `data-fulltext="${escapeHtml(totalVal)}"` : ''}>${totalVal}</td><td class="cell-ellipsis m-sum-name" data-label="種別" ${subText ? `data-fulltext="${escapeHtml(subText)}"` : ''}>${escapeHtml(subText)}</td><td class="cell-ellipsis-xs" data-label="確定申告" data-fulltext="${escapeHtml(s.taxReturn || '')}">${escapeHtml(s.taxReturn || '')}</td><td class="cell-ellipsis-xs" data-label="率" data-fulltext="${escapeHtml(s.ratio || '')}">${escapeHtml(s.ratio || '')}</td><td class="cell-ellipsis-wide" data-label="備考" data-fulltext="${escapeHtml(s.note || '')}">${escapeHtml(s.note || '')}</td><td class="m-sum-act">${s._isHeader ? '' : `<button type="button" class="btn btn-outline btn-sm m-only-detail" data-sum-no="${s._no}">詳細</button>`}</td></tr>`;
		}).join('');
		applySavedColWidthsFor(document.getElementById('summaryTable'));
	}

	function renderTrialTable(tbRows) {
		const tbody = document.getElementById('trialTableBody'); if (!tbody) return;
		const qGroup = (document.getElementById('fltTrialGroup')?.value || '').trim().toLowerCase();
		const qMinor = (document.getElementById('fltTrialMinor')?.value || '').trim().toLowerCase();
		const rows = (tbRows || []).filter((r) => (!qGroup || `${r.category5 || ''} ${r.majorGroup || ''}`.toLowerCase().includes(qGroup)) && (!qMinor || String(r.minorAccount || '').toLowerCase().includes(qMinor)));
		document.getElementById('trialCountLabel').textContent = rows.length;
		document.getElementById('trialFilteredSumLabel').textContent = formatYen(rows.reduce((a, r) => a + (Number(r.balance) || 0), 0));
		if (rows.length === 0) { tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:20px;">該当なし</td></tr>'; return; }
		tbody.innerHTML = rows.map((r) => {
			const dText = formatYen(r.debitTotal), cText = formatYen(r.creditTotal), bText = formatYen(r.balance), meta = `${r.category5 || '-'} / ${r.majorGroup || '-'}`;
			return `<tr><td class="cell-ellipsis m-tri-meta" data-label="区分・大種別" data-fulltext="${escapeHtml(meta)}">${escapeHtml(meta)}</td><td class="cell-ellipsis" data-label="大種別" data-fulltext="${escapeHtml(r.majorGroup)}">${escapeHtml(r.majorGroup)}</td><td class="cell-ellipsis m-tri-name" data-label="小種別" data-fulltext="${escapeHtml(r.minorAccount)}"><strong>${escapeHtml(r.minorAccount)}</strong></td><td class="num cell-ellipsis-sm m-tri-dr" data-label="借方合計" data-fulltext="${escapeHtml(dText)}">${dText}</td><td class="num cell-ellipsis-sm m-tri-cr" data-label="貸方合計" data-fulltext="${escapeHtml(cText)}">${cText}</td><td class="num cell-ellipsis-sm m-tri-bal ${r.balance < 0 ? 'neg' : ''}" data-label="残高" data-fulltext="${escapeHtml(bText)}">${bText}</td><td class="m-tri-act"><button type="button" class="btn btn-outline btn-sm m-only-detail" data-trial-minor="${escapeHtml(r.minorAccount)}">詳細</button></td></tr>`;
		}).join('');
		applySavedColWidthsFor(document.getElementById('trialTable'));
	}

	function aggregateByMajorGroup(tbRows) {
		const map = {}; tbRows.forEach((r) => { const g = r.majorGroup || 'その他'; map[g] = (map[g] || 0) + r.balance; }); return map;
	}

	function renderFinancialStatements(tbRows, prevTbRows) {
		const cur = aggregateByMajorGroup(tbRows), prv = aggregateByMajorGroup(prevTbRows);
		const showYoy = document.getElementById('chkShowYoy')?.checked ?? true, yoyCls = showYoy ? 'num yoy-col' : 'num yoy-col hide-col';
		const expGroups = ['支出', '税金', 'その他支出'], revGroups = ['収入', '株式収入', 'その他収入'];
		const expSum = expGroups.reduce((a, g) => a + (cur[g] || 0), 0), revSum = revGroups.reduce((a, g) => a + (cur[g] || 0), 0);
		const netIncome = revSum - expSum;
		const prevNetIncome = revGroups.reduce((a, g) => a + (prv[g] || 0), 0) - expGroups.reduce((a, g) => a + (prv[g] || 0), 0);
		const prevRevSum = revGroups.reduce((a, g) => a + (prv[g] || 0), 0);

		document.getElementById('plExpenseBody').innerHTML = expGroups.map((g) => `<tr><td class="${yoyCls}">${formatYen((cur[g] || 0) - (prv[g] || 0))}</td><td>${g}</td><td class="num">${formatYen(cur[g] || 0)}</td></tr>`).join('') +
			`<tr><td class="${yoyCls} ${netIncome - prevNetIncome < 0 ? 'neg' : ''}">${formatYen(netIncome - prevNetIncome)}</td><td><strong>当期純利益</strong></td><td class="num ${netIncome < 0 ? 'neg' : ''}"><strong>${formatYen(netIncome)}</strong></td></tr><tr class="fs-total"><td class="${yoyCls}">${formatYen(revSum - prevRevSum)}</td><td>合計</td><td class="num">${formatYen(revSum)}</td></tr>`;
		document.getElementById('plRevenueBody').innerHTML = revGroups.map((g) => `<tr><td>${g}</td><td class="num">${formatYen(cur[g] || 0)}</td><td class="${yoyCls}">${formatYen((cur[g] || 0) - (prv[g] || 0))}</td></tr>`).join('') +
			`<tr><td>&nbsp;</td><td></td><td class="${yoyCls}"></td></tr><tr class="fs-total"><td>合計</td><td class="num">${formatYen(revSum)}</td><td class="${yoyCls}">${formatYen(revSum - prevRevSum)}</td></tr>`;

		const assetGroups = ['現金・預金', '金融商品', 'キャッシュレス'], liabGroups = ['未払金', '奨学金', 'その他'];
		const assetTotal = assetGroups.reduce((a, g) => a + (cur[g] || 0), 0), prevAssetTotal = assetGroups.reduce((a, g) => a + (prv[g] || 0), 0);
		const carryOver = cur['前年繰越'] || 0, otherAsset = cur['その他資産'] || 0;
		const bsRightTotal = liabGroups.reduce((a, g) => a + (cur[g] || 0), 0) + carryOver + otherAsset + netIncome;
		const prevBsRightTotal = liabGroups.reduce((a, g) => a + (prv[g] || 0), 0) + (prv['前年繰越'] || 0) + (prv['その他資産'] || 0) + prevNetIncome;

		document.getElementById('bsAssetBody').innerHTML = assetGroups.map((g) => `<tr><td class="${yoyCls}">${formatYen((cur[g] || 0) - (prv[g] || 0))}</td><td>${g}</td><td class="num">${formatYen(cur[g] || 0)}</td></tr>`).join('') +
			`<tr><td class="${yoyCls}"></td><td>&nbsp;</td><td></td></tr><tr><td class="${yoyCls}"></td><td>&nbsp;</td><td></td></tr><tr><td class="${yoyCls}"></td><td>&nbsp;</td><td></td></tr><tr class="fs-total"><td class="${yoyCls}">${formatYen(assetTotal - prevAssetTotal)}</td><td>合計</td><td class="num">${formatYen(assetTotal)}</td></tr>`;
		document.getElementById('bsLiabilityBody').innerHTML = liabGroups.map((g) => `<tr><td>${g}</td><td class="num">${formatYen(cur[g] || 0)}</td><td class="${yoyCls}">${formatYen((cur[g] || 0) - (prv[g] || 0))}</td></tr>`).join('') +
			`<tr class="bs-equity-boundary"><td>前年繰越</td><td class="num">${formatYen(carryOver)}</td><td class="${yoyCls}">${formatYen(carryOver - (prv['前年繰越'] || 0))}</td></tr><tr><td>その他資産</td><td class="num ${otherAsset < 0 ? 'neg' : ''}">${formatYen(otherAsset)}</td><td class="${yoyCls}">${formatYen(otherAsset - (prv['その他資産'] || 0))}</td></tr><tr><td>繰越利益剰余金（当期純利益）</td><td class="num ${netIncome < 0 ? 'neg' : ''}">${formatYen(netIncome)}</td><td class="${yoyCls}">${formatYen(netIncome - prevNetIncome)}</td></tr><tr class="fs-total"><td>合計</td><td class="num">${formatYen(bsRightTotal)}</td><td class="${yoyCls}">${formatYen(bsRightTotal - prevBsRightTotal)}</td></tr>`;
		document.querySelectorAll('.yoy-col').forEach((el) => el.classList.toggle('hide-col', !showYoy));
	}
	document.getElementById('chkShowYoy')?.addEventListener('change', () => renderFinancialStatements(computeTrialBalance(STATE.journals, STATE.accounts), computeTrialBalance(STATE.prevJournals, STATE.prevAccounts)));

	// =========================================================================
	// 6. 予算・マスタ編集（D&D/つまみ）・インポート・CSV/TSV出力
	// =========================================================================
	function getExpenseAccountSet() { return new Set(STATE.accounts.filter((a) => a.category5 === '費用').map((a) => a.minorAccount)); }
	function renderBudgetStatus() {
		const expSet = getExpenseAccountSet(), nowMonth = String(new Date().getMonth() + 1).padStart(2, '0');
		let monthSpent = 0, yearSpent = 0;
		STATE.journals.forEach((j) => { if (expSet.has(j.debitAccount)) { const amt = parseYen(j.debitAmount); yearSpent += amt; if (String(j.date).startsWith(nowMonth + '/')) monthSpent += amt; } });
		const mBudget = parseYen(STATE.budgets.find((b) => b.month === nowMonth && b.category === '全体')?.amount || 0);
		const yBudget = parseYen(STATE.budgets.find((b) => b.month === '年間' && b.category === '全体')?.amount || 0);
		const mText = document.getElementById('monthBudgetText'), mRem = document.getElementById('monthRemainText'), yText = document.getElementById('yearBudgetText');
		if (mBudget > 0) { const rem = mBudget - monthSpent; mText.textContent = `${formatYen(mBudget)} / 使用: ${formatYen(monthSpent)}`; mRem.textContent = formatYen(rem) + (rem < 0 ? ' ⚠️予算オーバー！' : ''); mRem.className = 'budget-val' + (rem < 0 ? ' over-budget' : ''); }
		else { mText.textContent = `未設定（今月使用: ${formatYen(monthSpent)}）`; mRem.textContent = '-'; mRem.className = 'budget-val'; }
		yText.textContent = yBudget > 0 ? `${formatYen(yBudget)} / 残: ${formatYen(yBudget - yearSpent)}` : `未設定（年間使用: ${formatYen(yearSpent)}）`;
	}

	function openModal(html, { wide = false } = {}) {
		const box = document.getElementById('modalContent'); if (!box) return;
		box.classList.toggle('modal-wide', Boolean(wide)); box.innerHTML = html;
		document.getElementById('modalBackdrop')?.classList.remove('hidden');
	}
	window.closeModal = () => { document.getElementById('modalContent')?.classList.remove('modal-wide'); document.getElementById('modalBackdrop')?.classList.add('hidden'); };

document.getElementById('openBudgetModalBtn')?.addEventListener('click', () => {
		const getVal = (m) => parseYen(STATE.budgets.find((b) => b.month === m && b.category === '全体')?.amount || 0);
		let inputs = '';
		for (let i = 1; i <= 12; i++) {
			const m = String(i).padStart(2, '0');
			inputs += `<div><label>${i}月予算</label><input type="number" class="form-control b-month-inp" data-m="${m}" value="${getVal(m)}"></div>`;
		}
		openModal(`
			<h2>🎯 ${STATE.currentYear}年 予算設定</h2>
			<div class="form-group" style="margin-bottom:14px;">
				<label>年間予算（円）</label>
				<input type="number" id="bYearInp" class="form-control" value="${getVal('年間')}">
			</div>
			<div class="form-grid">${inputs}</div>
			<div id="budgetValidationMsg" class="budget-error hidden"></div>
			<div class="flex-row" style="justify-content:flex-end; margin-top:16px;">
				<button type="button" class="btn btn-outline" onclick="closeModal()">キャンセル</button>
				<button type="button" class="btn btn-primary" id="saveBudgetBtn">保存する</button>
			</div>
		`);

		document.getElementById('saveBudgetBtn')?.addEventListener('click', () => {
			const yearBudget = Number(document.getElementById('bYearInp').value) || 0;
			const monthInputs = Array.from(document.querySelectorAll('.b-month-inp'));
			const monthSum = monthInputs.reduce((acc, inp) => acc + (Number(inp.value) || 0), 0);
			const diff = monthSum - yearBudget;
			const errEl = document.getElementById('budgetValidationMsg');

			if (diff !== 0) {
				const sign = diff > 0 ? '+' : '';
				errEl.textContent = `⚠️ 年間予算（${formatYen(yearBudget)}）と月別予算の合計（${formatYen(monthSum)}）が一致していません（差額: ${sign}${diff.toLocaleString()}円）。`;
				errEl.classList.remove('hidden');
				return;
			}

			errEl.classList.add('hidden');
			const list = [{ month: '年間', category: '全体', amount: yearBudget }];
			monthInputs.forEach((inp) => list.push({ month: inp.dataset.m, category: '全体', amount: Number(inp.value) || 0 }));
			STATE.budgets = list;
			renderBudgetStatus();
			closeModal();
			showToast('予算を設定しました');
		});
	});

	function attachMasterRowDnD_(tbody) {
		let dragRow = null;
		tbody.querySelectorAll('tr').forEach((tr) => {
			tr.draggable = true;
			tr.addEventListener('dragstart', () => { dragRow = tr; tr.style.opacity = '0.5'; });
			tr.addEventListener('dragend', () => { if (dragRow) dragRow.style.opacity = ''; dragRow = null; tbody.querySelectorAll('tr').forEach((r) => r.classList.remove('drag-over')); });
			tr.addEventListener('dragover', (e) => { e.preventDefault(); if (!dragRow || dragRow === tr) return; tbody.querySelectorAll('tr').forEach((r) => r.classList.remove('drag-over')); tr.classList.add('drag-over'); });
			tr.addEventListener('drop', (e) => { e.preventDefault(); if (!dragRow || dragRow === tr) return; const rect = tr.getBoundingClientRect(); tbody.insertBefore(dragRow, e.clientY > rect.top + rect.height / 2 ? tr.nextSibling : tr); tr.classList.remove('drag-over'); });
		});
		tbody.querySelectorAll('.drag-handle').forEach((handle) => {
			handle.addEventListener('pointerdown', (e) => {
				if (e.pointerType === 'mouse') return; e.preventDefault();
				const row = handle.closest('tr'); handle.setPointerCapture(e.pointerId); row.style.opacity = '0.65';
				const onMove = (ev) => { const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('tbody tr'); if (!target || target.parentElement !== tbody || target === row) return; const rect = target.getBoundingClientRect(); tbody.insertBefore(row, ev.clientY > rect.top + rect.height / 2 ? target.nextSibling : target); };
				const onUp = () => { row.style.opacity = ''; handle.removeEventListener('pointermove', onMove); handle.removeEventListener('pointerup', onUp); handle.removeEventListener('pointercancel', onUp); };
				handle.addEventListener('pointermove', onMove); handle.addEventListener('pointerup', onUp); handle.addEventListener('pointercancel', onUp);
			});
		});
	}

	function insertMasterRowRelative_(tbodyId, pos, makeHtml) {
		const tbody = document.getElementById(tbodyId); if (!tbody) return;
		const checked = Array.from(tbody.querySelectorAll('.m-row-chk:checked')).map((el) => el.closest('tr'));
		const tr = document.createElement('tr'); tr.innerHTML = makeHtml();
		if (checked.length === 1) tbody.insertBefore(tr, pos === 'before' ? checked[0] : checked[0].nextSibling);
		else tbody.appendChild(tr);
		attachMasterRowDnD_(tbody);
	}
	function deleteSelectedMasterRows_(tbodyId) {
		const targets = Array.from(document.getElementById(tbodyId)?.querySelectorAll('.m-row-chk:checked') || []);
		if (targets.length === 0) { showToast('削除する行にチェックを入れてください', 'error'); return; }
		targets.forEach((chk) => chk.closest('tr').remove());
		showToast(`${targets.length}行を削除しました（保存で確定）`);
	}

	const makeSummaryRowHtml_ = (s = {}) => `<td><span class="drag-handle">⋮⋮</span></td><td style="text-align:center;"><input type="checkbox" class="m-row-chk"></td><td><input type="text" class="form-control s-name" value="${escapeHtml(s.name || '')}"></td><td><input type="text" class="form-control s-desc" value="${escapeHtml(s.description || '')}"></td><td><input type="text" class="form-control s-acc" list="accountDatalist" value="${escapeHtml(s.accountType || '')}"></td><td><select class="form-control s-tax"><option value="-" ${s.taxReturn !== '〇' ? 'selected' : ''}>-</option><option value="〇" ${s.taxReturn === '〇' ? 'selected' : ''}>〇</option></select></td><td><input type="text" class="form-control s-ratio" value="${escapeHtml(s.ratio || '-')}"></td><td><input type="text" class="form-control s-note" value="${escapeHtml(s.note || '')}"></td>`;
	const makeAccountRowHtml_ = (a = {}) => {
		const cats = ['借方', '貸方', '純資産', '費用', '収益', '-'], cur = a.category5 || '費用';
		return `<td><span class="drag-handle">⋮⋮</span></td><td style="text-align:center;"><input type="checkbox" class="m-row-chk"></td><td><select class="form-control a-cat">${cats.map((c) => `<option value="${c}" ${cur === c ? 'selected' : ''}>${c}</option>`).join('')}</select></td><td><input type="text" class="form-control a-major" value="${escapeHtml(a.majorGroup || '')}"></td><td><input type="text" class="form-control a-minor" value="${escapeHtml(a.minorAccount || '')}"></td>`;
	};

	document.getElementById('openSummaryEditBtn')?.addEventListener('click', () => {
		openModal(`<h2>✏️ 【摘要】マスタ編集</h2><div class="master-edit-toolbar"><div class="flex-row"><button type="button" class="btn btn-outline btn-sm" id="sumAddBefore">↑ 選択行の前に追加</button><button type="button" class="btn btn-outline btn-sm" id="sumAddAfter">↓ 選択行の後に追加</button><button type="button" class="btn btn-outline btn-sm" id="sumDelSel" style="color:var(--danger);">🗑️ 選択行を削除</button></div><div class="flex-row"><button type="button" class="btn btn-outline" onclick="closeModal()">キャンセル</button><button type="button" class="btn btn-primary" id="sumSaveBtn">保存する</button></div></div><div class="table-scroll master-edit-table" style="max-height:60vh;"><table><thead><tr><th style="width:42px;">入替</th><th style="width:42px;">選択</th><th>摘要名</th><th>説明</th><th>連動科目</th><th>確定申告</th><th>率</th><th>備考</th></tr></thead><tbody id="editSummaryTbody">${STATE.summaries.map((s) => `<tr>${makeSummaryRowHtml_(s)}</tr>`).join('')}</tbody></table></div>`, { wide: true });
		const tb = document.getElementById('editSummaryTbody'); attachMasterRowDnD_(tb);
		document.getElementById('sumAddBefore')?.addEventListener('click', () => insertMasterRowRelative_('editSummaryTbody', 'before', makeSummaryRowHtml_));
		document.getElementById('sumAddAfter')?.addEventListener('click', () => insertMasterRowRelative_('editSummaryTbody', 'after', makeSummaryRowHtml_));
		document.getElementById('sumDelSel')?.addEventListener('click', () => deleteSelectedMasterRows_('editSummaryTbody'));
		document.getElementById('sumSaveBtn')?.addEventListener('click', () => {
			STATE.summaries = Array.from(tb.querySelectorAll('tr')).map((tr, i) => ({ no: i + 1, name: tr.querySelector('.s-name').value.trim(), description: tr.querySelector('.s-desc').value.trim(), totalAmount: tr.querySelector('.s-desc').value.trim() ? '¥0' : '', accountType: tr.querySelector('.s-acc').value.trim(), taxReturn: tr.querySelector('.s-tax').value, ratio: tr.querySelector('.s-ratio').value.trim() || '-', note: tr.querySelector('.s-note').value.trim() })).filter((x) => x.name);
			recalculateAndRenderAll(); closeModal(); showToast('摘要マスタを更新しました');
		});
	});

	document.getElementById('openAccountEditBtn')?.addEventListener('click', () => {
		openModal(`<h2>✏️ 勘定科目マスタ編集</h2><div class="master-edit-toolbar"><div class="flex-row"><button type="button" class="btn btn-outline btn-sm" id="accAddBefore">↑ 選択行の前に追加</button><button type="button" class="btn btn-outline btn-sm" id="accAddAfter">↓ 選択行の後に追加</button><button type="button" class="btn btn-outline btn-sm" id="accDelSel" style="color:var(--danger);">🗑️ 選択行を削除</button></div><div class="flex-row"><button type="button" class="btn btn-outline" onclick="closeModal()">キャンセル</button><button type="button" class="btn btn-primary" id="accSaveBtn">保存する</button></div></div><div class="table-scroll master-edit-table" style="max-height:60vh;"><table><thead><tr><th style="width:42px;">入替</th><th style="width:42px;">選択</th><th>区分</th><th>大種別</th><th>小種別</th></tr></thead><tbody id="editAccountTbody">${STATE.accounts.map((a) => `<tr>${makeAccountRowHtml_(a)}</tr>`).join('')}</tbody></table></div>`, { wide: true });
		const tb = document.getElementById('editAccountTbody'); attachMasterRowDnD_(tb);
		document.getElementById('accAddBefore')?.addEventListener('click', () => insertMasterRowRelative_('editAccountTbody', 'before', makeAccountRowHtml_));
		document.getElementById('accAddAfter')?.addEventListener('click', () => insertMasterRowRelative_('editAccountTbody', 'after', makeAccountRowHtml_));
		document.getElementById('accDelSel')?.addEventListener('click', () => deleteSelectedMasterRows_('editAccountTbody'));
		document.getElementById('accSaveBtn')?.addEventListener('click', () => {
			STATE.accounts = Array.from(tb.querySelectorAll('tr')).map((tr) => ({ category5: tr.querySelector('.a-cat').value, majorGroup: tr.querySelector('.a-major').value.trim() || '支出', minorAccount: tr.querySelector('.a-minor').value.trim(), debitTotal: 0, creditTotal: 0, balance: 0 })).filter((x) => x.minorAccount);
			recalculateAndRenderAll(); closeModal(); showToast('勘定科目マスタを更新しました');
		});
	});

	// インポート
	document.getElementById('openImportModalBtn')?.addEventListener('click', () => {
		openModal(`<h2>📥 CSV / TSV 一括インポート（${STATE.currentYear}年度）</h2><div class="form-group" style="margin-bottom:10px;"><label>① 取り込み対象（必須）</label><select id="impTypeSelect" class="form-control"><option value="" selected>-- 選択してください --</option><option value="journal">【仕訳帳】</option><option value="summary">【摘要】</option><option value="trial">【合計残高試算表】</option></select></div><div style="font-size:0.78rem;color:var(--muted);margin-bottom:10px;">テンプレート：<button type="button" class="btn-link-subtle" data-tpl="journal">仕訳帳</button> / <button type="button" class="btn-link-subtle" data-tpl="summary">摘要</button> / <button type="button" class="btn-link-subtle" data-tpl="trial">試算表</button></div><div class="form-group"><label>② ファイルまたは貼り付け</label><input type="file" id="impFileInput" accept=".txt,.csv,.tsv" class="form-control" style="margin-bottom:6px;"><textarea id="impTextArea" class="form-control" rows="8"></textarea></div><div id="dupResolutionArea" class="hidden" style="margin-top:12px;"></div><div class="flex-row" style="justify-content:flex-end;margin-top:12px;"><button type="button" class="btn btn-outline" onclick="closeModal()">閉じる</button><button type="button" class="btn btn-primary" id="runImportCheckBtn">取り込み＆重複チェック実行</button></div>`);
		document.querySelectorAll('[data-tpl]').forEach((b) => b.addEventListener('click', () => {
			const k = b.dataset.tpl, h = k === 'journal' ? ['日付', '借方科目', '金額', '貸方科目', '金額', '分割', 'リボ', 'Skip', '確定申告', '率', '摘要', '備考'] : k === 'summary' ? ['No.', '摘要名', '説明', '合計額', '種別', '確定申告', '率', '備考'] : ['勘定科目', '大種別', '小種別', '借方合計', '貸方合計', '残高'];
			triggerDownload([h], `template_${k}.tsv`, 'tsv');
		}));
		document.getElementById('impFileInput')?.addEventListener('change', (e) => { const f = e.target.files[0]; if (!f) return; const r = new FileReader(); r.onload = (ev) => { document.getElementById('impTextArea').value = ev.target.result; }; r.readAsText(f, 'UTF-8'); });
		document.getElementById('runImportCheckBtn')?.addEventListener('click', processImportText);
	});

	function parseDelimitedLines(raw) {
		const lines = raw.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
		if (!lines.length) return [];
		const sep = lines[0].includes('\t') ? '\t' : ',';
		return lines.map((line) => line.split(sep).map((c) => c.replace(/^"|"$/g, '').trim()));
	}

async function processImportText() {
		const kind = document.getElementById('impTypeSelect').value;
		if (!kind) { showToast('取り込み対象のデータ種別を選択してください。', 'error'); return; }
		const raw = document.getElementById('impTextArea').value, rows = parseDelimitedLines(raw);
		if (rows.length < 2) { showToast('ヘッダ行＋データ行が必要です。', 'error'); return; }
		const years = Array.from(new Set((raw.match(/20\d{2}/g) || []).filter((y) => y !== STATE.currentYear)));
		if (years.length > 0 && !confirm(`対象年度は【${STATE.currentYear}年】ですが、${years.join(',')}年が含まれます。続行しますか？`)) return;

		if (kind === 'summary') {
			const list = rows.slice(1).map((r, i) => ({ no: r[0] || (i + 1), name: r[1] || '', description: r[2] || '', totalAmount: r[3] || '', accountType: r[4] || '', taxReturn: r[5] || '-', ratio: r[6] || '-', note: r[7] || '' })).filter((x) => x.name);
			STATE.summaries = list;
			recalculateAndRenderAll(); closeModal();
			if (STATE.isLoggedIn) {
				try {
					await callGasApi('saveSummaries', { year: STATE.currentYear, payload: { list } });
					showToast(`摘要マスタ ${list.length}件を保存しました`);
				} catch (err) {
					showToast(err?.message || '摘要マスタの保存に失敗しました', 'error');
				}
			} else {
				showToast(`摘要マスタ ${list.length}件を取り込みました`);
			}
			return;
		}
		if (kind === 'trial') {
			const list = rows.slice(1).map((r) => ({
				category5: r[0] || '費用',
				majorGroup: r[1] || '支出',
				minorAccount: r[2] || '',
				debitTotal: parseYen(r[3]),
				creditTotal: parseYen(r[4]),
				balance: parseYen(r[5])
			})).filter((x) => x.minorAccount);
			STATE.accounts = list;
			recalculateAndRenderAll(); closeModal();
			if (STATE.isLoggedIn) {
				try {
					await callGasApi('saveAccounts', { year: STATE.currentYear, payload: { list } });
					showToast(`試算表マスタ ${list.length}件を保存しました`);
				} catch (err) {
					showToast(err?.message || '試算表マスタの保存に失敗しました', 'error');
				}
			} else {
				showToast(`試算表マスタ ${list.length}件を取り込みました`);
			}
			return;
		}
		PENDING_IMPORT_NEW = []; PENDING_IMPORT_DUPS = [];
		rows.slice(1).forEach((r) => {
			if (!r[0] || !r[1]) return;
			const item = { date: formatDateWithDow(r[0]), debitAccount: r[1], debitAmount: parseYen(r[2]), creditAccount: r[3] || '', creditAmount: parseYen(r[4] || r[2]), installment: r[5] || '-', revolving: r[6] || '-', skip: r[7] || '-', taxReturn: r[8] || '-', ratio: r[9] || '-', summary: r[10] || '-', note: r[11] || '' };
			const dup = STATE.journals.find((ex) => ex.date === item.date && ex.debitAccount === item.debitAccount && parseYen(ex.debitAmount) === item.debitAmount && ex.creditAccount === item.creditAccount && (ex.note || '') === (item.note || ''));
			if (dup) PENDING_IMPORT_DUPS.push({ incoming: item, existing: dup }); else PENDING_IMPORT_NEW.push(item);
		});
		if (PENDING_IMPORT_DUPS.length === 0) { await finalizeJournalImport(); return; }
		const area = document.getElementById('dupResolutionArea');
		area.innerHTML = `<div style="background:#fce8e6;border:1px solid #f6aea9;padding:12px;border-radius:8px;"><strong>⚠️ ${PENDING_IMPORT_DUPS.length}件の重複候補</strong><div class="table-scroll" style="max-height:220px;background:#fff;margin-top:8px;"><table><thead><tr><th>日付</th><th>借方</th><th>金額</th><th>対処</th></tr></thead><tbody>${PENDING_IMPORT_DUPS.map((d, i) => `<tr><td>${escapeHtml(d.incoming.date)}</td><td>${escapeHtml(d.incoming.debitAccount)}</td><td class="num">${formatYen(d.incoming.debitAmount)}</td><td><select class="form-control dup-action-sel" data-idx="${i}"><option value="skip">スキップ</option><option value="both">両方残す</option><option value="overwrite">上書き</option></select></td></tr>`).join('')}</tbody></table></div><button type="button" class="btn btn-success btn-sm" style="margin-top:10px;" id="confirmDupImportBtn">確定して取り込む</button></div>`;
		area.classList.remove('hidden');
		document.getElementById('confirmDupImportBtn')?.addEventListener('click', finalizeJournalImport);
	}

	async function finalizeJournalImport() {
		const rowsToAdd = [...PENDING_IMPORT_NEW];
		const rowsToOverwrite = [];
		document.querySelectorAll('.dup-action-sel').forEach((sel) => {
			const d = PENDING_IMPORT_DUPS[Number(sel.dataset.idx)];
			if (sel.value === 'both') rowsToAdd.push(d.incoming);
			else if (sel.value === 'overwrite') rowsToOverwrite.push({ ...d.incoming, targetId: d.existing.id });
		});

		if (!STATE.isLoggedIn) {
			rowsToOverwrite.forEach((ov) => { const i = STATE.journals.findIndex((x) => x.id === ov.targetId); if (i !== -1) STATE.journals[i] = { ...ov, id: ov.targetId }; });
			rowsToAdd.forEach((a, i) => STATE.journals.push({ ...a, id: 'IMP_' + Date.now() + '_' + i }));
			recalculateAndRenderAll(); closeModal(); showToast('インポート完了');
			return;
		}

		try {
			await callGasApi('importData', {
				year: STATE.currentYear,
				payload: { rowsToAdd, rowsToOverwrite }
			});
			closeModal();
			await loadWorkspaceFromApi(STATE.currentYear);
			showToast(`インポート完了（追加: ${rowsToAdd.length}件 / 上書き: ${rowsToOverwrite.length}件）`);
		} catch (err) {
			showToast(err?.message || 'インポートの保存に失敗しました', 'error');
		}
	}

	// CSV/TSV出力
	function triggerDownload(rows2d, filename, fmt) {
		const sep = fmt === 'tsv' ? '\t' : ',';
		const text = rows2d.map((r) => r.map((c) => { const s = String(c ?? ''); return fmt === 'csv' ? '"' + s.replace(/"/g, '""') + '"' : s.replace(/\t/g, ' '); }).join(sep)).join('\r\n');
		const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), text], { type: fmt === 'tsv' ? 'text/tab-separated-values;charset=utf-8;' : 'text/csv;charset=utf-8;' });
		const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url);
	}
	const exportJournals = (fmt) => triggerDownload([['日付', '借方科目', '金額', '貸方科目', '金額', '分割', 'リボ', 'Skip', '確定申告', '率', '摘要', '備考'], ...getFilteredAndSortedJournals().map((j) => [j.date, j.debitAccount, parseYen(j.debitAmount), j.creditAccount, parseYen(j.creditAmount || j.debitAmount), j.installment || '-', j.revolving || '-', j.skip || '-', j.taxReturn || '-', j.ratio || '-', j.summary || '-', j.note || ''])], `balance-kakeibo_journal_${STATE.currentYear}.${fmt}`, fmt);
	document.getElementById('exportJournalCsvBtn')?.addEventListener('click', () => exportJournals('csv'));
	document.getElementById('exportJournalTsvBtn')?.addEventListener('click', () => exportJournals('tsv'));
	document.getElementById('exportSummaryCsvBtn')?.addEventListener('click', () => triggerDownload([['No.', '摘要名', '説明', '合計額', '種別', '確定申告', '率', '備考'], ...STATE.summaries.map((s, i) => [i + 1, s.name, s.description, s.totalAmount, s.accountType, s.taxReturn, s.ratio, s.note])], `balance-kakeibo_summary_${STATE.currentYear}.csv`, 'csv'));
	document.getElementById('exportSummaryTsvBtn')?.addEventListener('click', () => triggerDownload([['No.', '摘要名', '説明', '合計額', '種別', '確定申告', '率', '備考'], ...STATE.summaries.map((s, i) => [i + 1, s.name, s.description, s.totalAmount, s.accountType, s.taxReturn, s.ratio, s.note])], `balance-kakeibo_summary_${STATE.currentYear}.tsv`, 'tsv'));
	document.getElementById('exportTrialCsvBtn')?.addEventListener('click', () => triggerDownload([['区分', '大種別', '小種別', '借方合計', '貸方合計', '残高'], ...computeTrialBalance(STATE.journals, STATE.accounts).map((r) => [r.category5, r.majorGroup, r.minorAccount, r.debitTotal, r.creditTotal, r.balance])], `balance-kakeibo_trial_${STATE.currentYear}.csv`, 'csv'));
	document.getElementById('exportTrialTsvBtn')?.addEventListener('click', () => triggerDownload([['区分', '大種別', '小種別', '借方合計', '貸方合計', '残高'], ...computeTrialBalance(STATE.journals, STATE.accounts).map((r) => [r.category5, r.majorGroup, r.minorAccount, r.debitTotal, r.creditTotal, r.balance])], `balance-kakeibo_trial_${STATE.currentYear}.tsv`, 'tsv'));
function exportFs(fmt) {
		const tb = computeTrialBalance(STATE.journals, STATE.accounts);
		const cur = aggregateByMajorGroup(tb);

		const assetCash = cur['現金・預金'] || 0;
		const assetFin = cur['金融商品'] || 0;
		const assetLess = cur['キャッシュレス'] || 0;
		const assetTotal = assetCash + assetFin + assetLess;

		const liabPay = cur['未払金'] || 0;
		const liabLoan = cur['奨学金'] || 0;
		const liabOther = cur['その他'] || 0;
		const carryOver = cur['前年繰越'] || 0;
		const otherAsset = cur['その他資産'] || 0;

		const expSpend = cur['支出'] || 0;
		const expTax = cur['税金'] || 0;
		const expOther = cur['その他支出'] || 0;
		const expSum = expSpend + expTax + expOther;

		const revIncome = cur['収入'] || 0;
		const revStock = cur['株式収入'] || 0;
		const revOther = cur['その他収入'] || 0;
		const revSum = revIncome + revStock + revOther;

		const netIncome = revSum - expSum;
		const bsRightTotal = liabPay + liabLoan + liabOther + carryOver + otherAsset + netIncome;

		const out = [
			[`${STATE.currentYear}年 貸借対照表（B/S）`, '', '', ''],
			['資産の部（借方）', '金額', '負債・純資産の部（貸方）', '金額'],
			['現金・預金', formatYen(assetCash), '未払金', formatYen(liabPay)],
			['金融商品', formatYen(assetFin), '奨学金', formatYen(liabLoan)],
			['キャッシュレス', formatYen(assetLess), 'その他', formatYen(liabOther)],
			['', '', '前年繰越', formatYen(carryOver)],
			['', '', 'その他資産', formatYen(otherAsset)],
			['', '', '繰越利益剰余金（当期純利益）', formatYen(netIncome)],
			['合計', formatYen(assetTotal), '合計', formatYen(bsRightTotal)],
			['', '', '', ''],
			[`${STATE.currentYear}年 損益計算書（P/L）`, '', '', ''],
			['費用の部（借方）', '金額', '収益の部（貸方）', '金額'],
			['支出', formatYen(expSpend), '収入', formatYen(revIncome)],
			['税金', formatYen(expTax), '株式収入', formatYen(revStock)],
			['その他支出', formatYen(expOther), 'その他収入', formatYen(revOther)],
			['当期純利益', formatYen(netIncome), '', ''],
			['合計', formatYen(revSum), '合計', formatYen(revSum)]
		];
		triggerDownload(out, `balance-kakeibo_fs_${STATE.currentYear}.${fmt}`, fmt);
	}

	document.getElementById('exportFsCsvBtn')?.addEventListener('click', () => exportFs('csv'));
	document.getElementById('exportFsTsvBtn')?.addEventListener('click', () => exportFs('tsv'));

	// 詳細・ガイド・ポップオーバー・ソート＆列幅リサイズ
function openJournalDetailModal(id) {
		const j = STATE.journals.find((x) => String(x.id) === String(id));
		if (!j) return;

		const debitAmtText = formatYen(parseYen(j.debitAmount));
		const creditAmtText = formatYen(parseYen(j.creditAmount || j.debitAmount));
		const rows = [
			['日付', j.date || '-'],
			['借方科目', j.debitAccount || '-'],
			['借方金額', debitAmtText],
			['貸方科目', j.creditAccount || '-'],
			['貸方金額', creditAmtText],
			['分割', j.installment || '-'],
			['リボ', j.revolving || '-'],
			['Skip', j.skip || '-'],
			['確定申告', j.taxReturn || '-'],
			['率', j.ratio || '-'],
			['摘要', j.summary || '-'],
			['備考', j.note || '']
		];

		openModal(`
			<h2>📄 仕訳の詳細</h2>
			<div class="table-scroll" style="max-height:60vh;">
				<table>
					<tbody>
						${rows.map(([k, v]) => `
							<tr>
								<th style="position:static; width:120px;">${escapeHtml(k)}</th>
								<td style="white-space:pre-wrap; word-break:break-word;">${escapeHtml(v)}</td>
							</tr>
						`).join('')}
					</tbody>
				</table>
			</div>
			<div class="flex-row" style="justify-content:flex-end; margin-top:14px;">
				<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
				<button type="button" class="btn btn-primary btn-sm" id="modalEditJournalBtn">編集</button>
			</div>
		`);

		document.getElementById('modalEditJournalBtn')?.addEventListener('click', () => {
			closeModal();
			editJournalRow(id);
		});
	}
	async function openAdminModal() {
		if (!STATE.isLoggedIn || !STATE.isAdmin) {
			openModal(`
				<h2>🛡️ 管理者画面・権限チェックの仕様案内</h2>
				<ul style="padding-left:20px;">
					<li>未ログインデモ時はUI確認のみです。</li>
					<li>本番ログイン（管理者）でホワイトリスト・AI読取上限・利用状況を確認できます。</li>
				</ul>
				<div class="flex-row" style="justify-content:flex-end;margin-top:14px;">
					<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
				</div>
			`);
			return;
		}

		let users = [];
		try {
			const res = await callGasApi('adminGetUsers');
			users = Array.isArray(res?.users) ? res.users : [];
		} catch (err) {
			showToast(err?.message || '管理者情報の取得に失敗しました', 'error');
			return;
		}

		const rowsHtml = users.map(u => `
			<tr>
				<td>${escapeHtml(u.email)}</td>
				<td>
					<select class="form-control adm-role" data-email="${escapeHtml(u.email)}" ${u.protectedAdmin ? 'disabled' : ''}>
						<option value="user" ${u.role !== 'admin' ? 'selected' : ''}>一般ユーザー</option>
						<option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理者</option>
					</select>
				</td>
				<td><input type="number" class="form-control adm-m-lim" data-email="${escapeHtml(u.email)}" min="0" value="${Number(u.monthlyLimit ?? 300)}"></td>
				<td><input type="number" class="form-control adm-d-lim" data-email="${escapeHtml(u.email)}" min="0" value="${Number(u.dailyLimit ?? 30)}"></td>
				<td class="num">${Number(u.usedThisMonth ?? 0)} / ${Number(u.monthlyLimit ?? 300)}</td>
				<td>${escapeHtml(u.lastAccessAt || '-')}</td>
				<td>
					<button type="button" class="btn btn-outline btn-sm adm-save-lim" data-email="${escapeHtml(u.email)}">上限保存</button>
					${u.protectedAdmin ? '<span style="font-size:0.75rem;color:var(--muted);">保護</span>' : `<button type="button" class="btn btn-outline btn-sm adm-del" data-email="${escapeHtml(u.email)}" style="color:var(--danger);">削除</button>`}
				</td>
			</tr>
		`).join('');

		openModal(`
			<h2>🛡️ 管理者画面（ホワイトリスト・AI読取上限・利用状況）</h2>
			<p style="font-size:0.82rem;color:var(--muted);margin-top:0;">※プライバシー隔離のため、各ユーザーの仕訳・残高・明細は表示されません。</p>
			<div class="flex-row" style="margin-bottom:12px;">
				<input type="email" id="admNewEmail" class="form-control" style="max-width:260px;" placeholder="追加するGoogleメール">
				<select id="admNewRole" class="form-control" style="width:auto;">
					<option value="user">一般ユーザー</option>
					<option value="admin">管理者</option>
				</select>
				<input type="number" id="admNewMonthly" class="form-control" style="width:110px;" min="0" value="300" placeholder="月間上限">
				<input type="number" id="admNewDaily" class="form-control" style="width:100px;" min="0" value="30" placeholder="日次上限">
				<button type="button" class="btn btn-primary btn-sm" id="admAddUserBtn">追加・更新</button>
			</div>
			<div class="table-scroll" style="max-height:55vh;">
				<table>
					<thead>
						<tr><th>メール</th><th>ロール</th><th>月間上限</th><th>日次上限</th><th class="num">今月利用</th><th>最終アクセス</th><th>操作</th></tr>
					</thead>
					<tbody>${rowsHtml || '<tr><td colspan="7" style="text-align:center;">登録ユーザーなし</td></tr>'}</tbody>
				</table>
			</div>
			<div class="flex-row" style="justify-content:flex-end;margin-top:14px;">
				<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
			</div>
		`, { wide: true });

		document.getElementById('admAddUserBtn')?.addEventListener('click', async () => {
			const email = document.getElementById('admNewEmail')?.value.trim();
			const role = document.getElementById('admNewRole')?.value || 'user';
			const monthlyLimit = Number(document.getElementById('admNewMonthly')?.value ?? 300);
			const dailyLimit = Number(document.getElementById('admNewDaily')?.value ?? 30);
			if (!email) { showToast('メールアドレスを入力してください', 'error'); return; }
			await callGasApi('adminSaveUser', { payload: { mode: 'upsert', email, role, monthlyLimit, dailyLimit } });
			showToast('ホワイトリストを更新しました');
			openAdminModal();
		});

		document.querySelectorAll('.adm-save-lim').forEach(btn => {
			btn.addEventListener('click', async () => {
				const email = btn.dataset.email;
				const role = document.querySelector(`.adm-role[data-email="${email}"]`)?.value || 'user';
				const monthlyLimit = Number(document.querySelector(`.adm-m-lim[data-email="${email}"]`)?.value ?? 300);
				const dailyLimit = Number(document.querySelector(`.adm-d-lim[data-email="${email}"]`)?.value ?? 30);
				await callGasApi('adminSaveUser', { payload: { mode: 'upsert', email, role, monthlyLimit, dailyLimit } });
				await callGasApi('adminUpdateLimits', { payload: { email, monthlyLimit, dailyLimit } });
				showToast('上限・ロールを保存しました');
			});
		});

		document.querySelectorAll('.adm-del').forEach(btn => {
			btn.addEventListener('click', async () => {
				const email = btn.dataset.email;
				if (!confirm(`${email} を許可リストから削除しますか？`)) return;
				await callGasApi('adminSaveUser', { payload: { mode: 'delete', email } });
				showToast('削除しました');
				openAdminModal();
			});
		});
	}
	document.getElementById('openAdminGuideBtn')?.addEventListener('click', openAdminModal);
	function renderDemoTrainStatus() { const el = document.getElementById('adminStats'); if (el) el.textContent = '状態: demo_offline ｜ 再学習APIは案Bで接続'; }
	document.getElementById('refreshStatusBtn')?.addEventListener('click', renderDemoTrainStatus);
	document.getElementById('retrainBtn')?.addEventListener('click', () => showToast('再学習実行は案Bで有効化されます', 'error'));

	const cellPopover = document.getElementById('cellPopover');
	['journalTableBody', 'summaryTableBody', 'trialTableBody'].forEach((tbodyId) => {
		document.getElementById(tbodyId)?.addEventListener('click', (e) => {
			const sumBtn = e.target.closest('button[data-sum-no]');
			if (sumBtn) {
				const s = getFilteredSummaries_().find((x) => x._no === Number(sumBtn.dataset.sumNo));
				if (s) {
					const totalVal = s._isHeader ? '-' : formatYen(s._totalNum || 0);
					const pairs = [
						['No.', String(s._no)],
						['摘要名', s.name || '-'],
						['説明', s.description || '-'],
						['合計額', totalVal],
						['種別（連動科目）', s.accountType || '-'],
						['確定申告', s.taxReturn || '-'],
						['率', s.ratio || '-'],
						['備考', s.note || '']
					];
					openModal(`
						<h2>🏷️ 摘要の詳細</h2>
						<div class="table-scroll" style="max-height:60vh;">
							<table>
								<tbody>
									${pairs.map(([k, v]) => `
										<tr>
											<th style="position:static; width:130px;">${escapeHtml(k)}</th>
											<td style="white-space:pre-wrap; word-break:break-word;">${escapeHtml(v)}</td>
										</tr>
									`).join('')}
								</tbody>
							</table>
						</div>
						<div class="flex-row" style="justify-content:flex-end; margin-top:14px;">
							<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
						</div>
					`);
				}
				return;
			}

			const triBtn = e.target.closest('button[data-trial-minor]');
			if (triBtn) {
				const r = computeTrialBalance(STATE.journals, STATE.accounts).find((x) => x.minorAccount === triBtn.dataset.trialMinor);
				if (r) {
					const pairs = [
						['勘定科目（区分）', r.category5 || '-'],
						['大種別', r.majorGroup || '-'],
						['小種別', r.minorAccount || '-'],
						['借方合計', formatYen(r.debitTotal)],
						['貸方合計', formatYen(r.creditTotal)],
						['残高', formatYen(r.balance)]
					];
					openModal(`
						<h2>⚖️ 試算表の詳細</h2>
						<div class="table-scroll" style="max-height:60vh;">
							<table>
								<tbody>
									${pairs.map(([k, v]) => `
										<tr>
											<th style="position:static; width:130px;">${escapeHtml(k)}</th>
											<td style="white-space:pre-wrap; word-break:break-word;">${escapeHtml(v)}</td>
										</tr>
									`).join('')}
								</tbody>
							</table>
						</div>
						<div class="flex-row" style="justify-content:flex-end; margin-top:14px;">
							<button type="button" class="btn btn-outline btn-sm" onclick="closeModal()">閉じる</button>
						</div>
					`);
				}
				return;
			}
			if (e.target.closest('button')) return;
			const td = e.target.closest('td[data-fulltext]'); if (!td || !td.dataset.fulltext) return;
			document.getElementById('cellPopoverLabel').textContent = td.dataset.label || '';
			document.getElementById('cellPopoverText').textContent = td.dataset.fulltext;
			cellPopover?.classList.remove('hidden');
			const rect = td.getBoundingClientRect();
			if (cellPopover) { cellPopover.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - 260)) + 'px'; cellPopover.style.top = Math.max(12, rect.bottom + 6) + 'px'; }
		});
	});
	document.addEventListener('click', (e) => { if (!e.target.closest('#cellPopover') && !e.target.closest('td[data-fulltext]')) cellPopover?.classList.add('hidden'); });

	function updateTableSortIndicators(tableId) {
		const st = TABLE_SORT_STATE[tableId];
		document.querySelectorAll(`#${tableId} thead th[data-sort-key]`).forEach((th) => { th.classList.remove('sort-asc', 'sort-desc'); if (st && th.dataset.sortKey === st.key) th.classList.add(st.dir === 'asc' ? 'sort-asc' : 'sort-desc'); });
	}
	function applySavedColWidthsFor(table) {
		if (!table) return;
		try {
			const widths = JSON.parse(localStorage.getItem(`kakeibo_col_widths_${table.id}_v1`) || '{}');
			Object.entries(widths).forEach(([idx, w]) => { const th = table.querySelectorAll('thead th')[Number(idx)]; if (th && w) { th.style.width = w + 'px'; th.style.minWidth = w + 'px'; } });
		} catch (_) {}
	}
	function initSortableAndResizableTable(tableId, onSortCallback) {
		const table = document.getElementById(tableId); if (!table || table.dataset.init === '1') return;
		table.dataset.init = '1';
		table.querySelectorAll('thead th[data-sort-key]').forEach((th) => {
			th.addEventListener('click', (e) => { if (e.target.classList.contains('col-resizer')) return; const key = th.dataset.sortKey, st = TABLE_SORT_STATE[tableId]; st.dir = st.key === key && st.dir === 'asc' ? 'desc' : 'asc'; st.key = key; onSortCallback(); });
		});
		table.querySelectorAll('thead th').forEach((th, idx) => {
			const handle = document.createElement('span'); handle.className = 'col-resizer'; th.appendChild(handle);
			handle.addEventListener('pointerdown', (e) => {
				e.preventDefault(); e.stopPropagation();
				const startX = e.clientX, startW = th.getBoundingClientRect().width;
				handle.classList.add('resizing'); handle.setPointerCapture(e.pointerId);
				const onMove = (ev) => { const w = Math.max(64, Math.round(startW + (ev.clientX - startX))); th.style.width = w + 'px'; th.style.minWidth = w + 'px'; };
				const onUp = () => {
					handle.classList.remove('resizing');
					try { const widths = JSON.parse(localStorage.getItem(`kakeibo_col_widths_${table.id}_v1`) || '{}'); widths[idx] = Math.round(th.getBoundingClientRect().width); localStorage.setItem(`kakeibo_col_widths_${table.id}_v1`, JSON.stringify(widths)); } catch (_) {}
					handle.removeEventListener('pointermove', onMove); handle.removeEventListener('pointerup', onUp); handle.removeEventListener('pointercancel', onUp);
				};
				handle.addEventListener('pointermove', onMove); handle.addEventListener('pointerup', onUp); handle.addEventListener('pointercancel', onUp);
			});
		});
		applySavedColWidthsFor(table);
	}
	function resetColWidthsForTable(tableId, rerenderFn) {
		localStorage.removeItem(`kakeibo_col_widths_${tableId}_v1`);
		const table = document.getElementById(tableId);
		if (table) table.querySelectorAll('thead th').forEach((th) => { th.style.width = ''; th.style.minWidth = ''; });
		rerenderFn(); showToast('列幅を初期状態に戻しました');
	}

	const AUTH_STORAGE_KEY = 'balance_kakeibo_auth_session_v1';

	function saveAuthSession_() {
		try {
			if (!STATE.isLoggedIn || !STATE.idToken) {
				localStorage.removeItem(AUTH_STORAGE_KEY);
				return;
			}
			localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
				idToken: STATE.idToken,
				email: STATE.email,
				isAdmin: Boolean(STATE.isAdmin),
				spreadsheetId: STATE.spreadsheetId || '',
				currentYear: STATE.currentYear
			}));
		} catch (_) {}
	}

	function clearAuthSession_() {
		try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch (_) {}
	}

	async function restoreAuthSessionIfAny_() {
		try {
			const raw = localStorage.getItem(AUTH_STORAGE_KEY);
			if (!raw) return false;
			const saved = JSON.parse(raw);
			if (!saved || !saved.idToken) return false;
			STATE.idToken = saved.idToken;
			const info = await callGasApi('getAccessInfo', { idToken: saved.idToken });
			if (!info?.allowed) {
				clearAuthSession_();
				STATE.idToken = '';
				return false;
			}
			STATE.isLoggedIn = true;
			STATE.isAdmin = Boolean(info.isAdmin);
			STATE.email = String(info.email || saved.email || '');
			STATE.spreadsheetId = String(info.spreadsheetId || saved.spreadsheetId || '');
			const targetY = saved.currentYear || STATE.currentYear;
			await loadWorkspaceFromApi(targetY);
			return true;
		} catch (_) {
			clearAuthSession_();
			STATE.isLoggedIn = false;
			STATE.isAdmin = false;
			STATE.email = '';
			STATE.idToken = '';
			return false;
		}
	}

	document.getElementById('resetJournalSortBtn')?.addEventListener('click', () => { TABLE_SORT_STATE.journalTable = { key: '', dir: 'asc' }; renderJournalTable(); showToast('ソートをリセットしました'); });
	document.getElementById('resetColWidthsBtn')?.addEventListener('click', () => resetColWidthsForTable('journalTable', renderJournalTable));
	document.getElementById('resetSummaryColWidthsBtn')?.addEventListener('click', () => resetColWidthsForTable('summaryTable', renderSummaryTable));
	document.getElementById('resetTrialColWidthsBtn')?.addEventListener('click', () => resetColWidthsForTable('trialTable', () => renderTrialTable(computeTrialBalance(STATE.journals, STATE.accounts))));

	['fltSummaryName', 'fltSummaryAcc', 'fltSummaryTax'].forEach((id) => { document.getElementById(id)?.addEventListener('input', renderSummaryTable); document.getElementById(id)?.addEventListener('change', renderSummaryTable); });
	['fltTrialGroup', 'fltTrialMinor'].forEach((id) => { document.getElementById(id)?.addEventListener('input', () => renderTrialTable(computeTrialBalance(STATE.journals, STATE.accounts))); });

	setupAccountSwitchLink();
	initSortableAndResizableTable('journalTable', renderJournalTable);
	initSortableAndResizableTable('summaryTable', renderSummaryTable);
	initSortableAndResizableTable('trialTable', () => renderTrialTable(computeTrialBalance(STATE.journals, STATE.accounts)));
	(async () => {
		const restored = await restoreAuthSessionIfAny_();
		if (!restored) {
			loadWorkspace(null);
		}
	})();
})();