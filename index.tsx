import { translations, quizQuestions, professions } from './data';
import { GoogleGenAI, Type } from "@google/genai";
import { marked } from 'marked';
import './index.css';

// HELPER: Get AI Client
const getAIClient = () => {
    return new GoogleGenAI({ apiKey: process.env.API_KEY });
};

// Helper: Wait function for retries
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Helper: Debounce function
function debounce<T extends (...args: any[]) => void>(func: T, delay: number): (...args: Parameters<T>) => void {
  let timeoutId: ReturnType<typeof setTimeout>;
  return function(this: any, ...args: Parameters<T>) {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => func.apply(this, args), delay);
  };
}

// --- SMART CACHING SYSTEM START ---
const CACHE_PREFIX = 'app_cache_v3_';
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 Hours Cache

const getCachedData = (key: string) => {
    try {
        const item = localStorage.getItem(CACHE_PREFIX + key);
        if (!item) return null;
        
        const { timestamp, payload } = JSON.parse(item);
        const now = Date.now();
        
        if (now - timestamp > CACHE_TTL) {
            localStorage.removeItem(CACHE_PREFIX + key);
            return null;
        }
        return payload;
    } catch (e) {
        console.warn("Cache read error:", e);
        return null;
    }
};

const setCachedData = (key: string, payload: any) => {
    try {
        const entry = { timestamp: Date.now(), payload };
        localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(entry));
    } catch (e) {
        try {
            localStorage.clear(); 
            const entry = { timestamp: Date.now(), payload };
            localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(entry));
        } catch (innerE) {
            console.warn("Cache write failed:", innerE);
        }
    }
};
// --- SMART CACHING SYSTEM END ---

// --- RATE LIMITER CLASS START ---
class RateLimiter {
    private queue: Array<{ task: () => Promise<any>; resolve: (value: any) => void; reject: (reason?: any) => void }> = [];
    private timestamps: number[] = [];
    private readonly rpmLimit: number;
    private processing = false;

    constructor(limit: number) {
        this.rpmLimit = limit;
    }

    add<T>(task: () => Promise<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            this.queue.push({ task, resolve, reject });
            this.process();
        });
    }

    private async process() {
        if (this.processing) return;
        this.processing = true;

        while (this.queue.length > 0) {
            const now = Date.now();
            this.timestamps = this.timestamps.filter(t => now - t < 60000);

            if (this.timestamps.length < this.rpmLimit) {
                const item = this.queue.shift();
                if (item) {
                    this.timestamps.push(Date.now());
                    
                    item.task()
                        .then(result => item.resolve(result))
                        .catch(error => item.reject(error));
                    
                    // Delay between requests
                    await new Promise(r => setTimeout(r, 1500)); 
                }
            } else {
                const oldest = this.timestamps[0];
                const waitTime = 60000 - (now - oldest) + 1000;
                if (waitTime > 0) {
                    await new Promise(r => setTimeout(r, waitTime));
                }
            }
        }
        this.processing = false;
    }
}

// Increased limit to 15 requests per minute for better UX
const apiRateLimiter = new RateLimiter(15);
// --- RATE LIMITER CLASS END ---

const root = document.getElementById('root') as HTMLElement;
const headerTitle = document.getElementById('header-title') as HTMLElement;
const footerText = document.getElementById('footer-text') as HTMLElement;
const langSwitcherContainer = document.getElementById('lang-switcher') as HTMLElement;
const headerActionsContainer = document.getElementById('header-actions') as HTMLElement;

// 1. Initial State
const initialState = {
  currentView: 'welcome',
  viewHistory: ['welcome'],
  currentLanguage: localStorage.getItem('preferredLanguage') || 'de',
  currentQuestionIndex: 0,
  userName: '',
  userAge: '',
  userAnswers: [] as any[], 
  userAnswersMap: {} as Record<string, any>, 
  professionsSearchTerm: '',
  professionsCurrentPage: 1,
  professionsAIState: { isLoading: false, results: null as any, error: null as string | null },
  savedResults: { isLoading: false, data: [] as any[], error: null as string | null },
  jobSearchState: { isLoading: false, results: null as any, error: null as string | null, sources: [], lastSearchTimestamp: 0, isFallback: false },
  jobSearchQuery: { title: '', location: '', radius: '20' },
  recentSearches: {
    jobs: JSON.parse(localStorage.getItem('recentJobSearches') || '[]'),
    professions: JSON.parse(localStorage.getItem('recentProfessionSearches') || '[]'),
  },
  resumeState: {
    fullName: '', jobTitle: '', email: '', phone: '', address: '', summary: '', skills: '', photo: null, 
    selectedTemplate: 'modern',
    experience: [{ id: Date.now(), company: '', position: '', startDate: '', endDate: '', description: '' }],
    education: [{ id: Date.now(), school: '', degree: '', startDate: '', endDate: '' }],
    isOptimizing: false, isEnhancingPhoto: false, isPreviewMode: false,
  },
  isAdminAuthenticated: false,
  loginError: null as string | null,
  activeReport: null as any,
  isNewReport: false,
  generationError: null as string | null,
  loadingMessage: null as string | null,
};

// 2. Reducer
const appReducer = (state: typeof initialState, action: any) => {
  switch (action.type) {
    case 'NAVIGATE_TO':
      return { ...state, currentView: action.payload, viewHistory: [...state.viewHistory, action.payload], generationError: null };
    case 'NAVIGATE_BACK': {
      if (state.viewHistory.length <= 1) return { ...state, currentView: 'welcome', viewHistory: ['welcome'] };
      const newHistory = [...state.viewHistory];
      newHistory.pop();
      return { ...state, currentView: newHistory[newHistory.length - 1], viewHistory: newHistory, generationError: null };
    }
    case 'NAVIGATE_HOME':
      return { ...state, currentView: 'welcome', viewHistory: ['welcome'], generationError: null };
    case 'SET_LANGUAGE':
      localStorage.setItem('preferredLanguage', action.payload);
      return { ...state, currentLanguage: action.payload };
    case 'NAVIGATE_TO_QUIZ_INTRO':
        return { ...state, currentView: 'quizIntro', viewHistory: [...state.viewHistory, 'quizIntro'] };
    case 'START_QUIZ':
      return { ...state, currentView: 'quiz', viewHistory: [...state.viewHistory, 'quiz'], currentQuestionIndex: 0, userAnswers: [], userAnswersMap: {} };
    case 'SET_QUESTION_INDEX':
      return { ...state, currentQuestionIndex: action.payload };
    case 'SET_USER_ANSWERS':
      return { ...state, userAnswers: action.payload.answers, userAnswersMap: { ...state.userAnswersMap, ...action.payload.mapUpdate }, userName: action.payload.name || state.userName, userAge: action.payload.age || state.userAge };
    case 'LOGIN_SUCCESS':
      return { ...state, isAdminAuthenticated: true, loginError: null, currentView: 'savedResultsList', viewHistory: [...state.viewHistory, 'savedResultsList'] };
    case 'LOGIN_FAIL':
      return { ...state, loginError: action.payload };
    case 'LOGOUT':
      return { ...state, isAdminAuthenticated: false, loginError: null, currentView: 'welcome', viewHistory: ['welcome'] };
    case 'REPORTS_LOAD_START':
        return { ...state, savedResults: { isLoading: true, data: [], error: null } };
    case 'REPORTS_LOAD_SUCCESS':
        return { ...state, savedResults: { isLoading: false, data: action.payload, error: null } };
    case 'REPORTS_LOAD_FAILURE':
        return { ...state, savedResults: { isLoading: false, data: [], error: action.payload } };
    case 'SET_ACTIVE_REPORT':
        return { ...state, activeReport: action.payload.report, isNewReport: action.payload.isNew, currentView: 'results', viewHistory: [...state.viewHistory, 'results'], generationError: null };
    case 'GENERATION_ERROR':
        return { ...state, currentView: 'generationError', generationError: action.payload, viewHistory: [...state.viewHistory, 'generationError'] };
    case 'SET_PROFESSIONS_STATE':
        return { ...state, professionsSearchTerm: action.payload.searchTerm, professionsCurrentPage: action.payload.page };
    case 'PROFESSIONS_AI_SEARCH_START':
        return { ...state, professionsAIState: { isLoading: true, results: null, error: null } };
    case 'PROFESSIONS_AI_SEARCH_SUCCESS':
        return { ...state, professionsAIState: { isLoading: false, results: action.payload, error: null } };
    case 'PROFESSIONS_AI_SEARCH_ERROR':
        return { ...state, professionsAIState: { isLoading: false, results: null, error: action.payload } };
    case 'JOB_SEARCH_START':
      // Allow passing initial data (e.g. portals) even while loading
      return { 
          ...state, 
          jobSearchState: { 
              ...state.jobSearchState, 
              isLoading: true, 
              results: action.payload?.initialResults || null, 
              error: null, 
              sources: [], 
              isFallback: false 
          } 
      };
    case 'JOB_SEARCH_SUCCESS':
      return { ...state, jobSearchState: { isLoading: false, results: action.payload.results, error: null, sources: action.payload.sources, lastSearchTimestamp: Date.now(), isFallback: action.payload.isFallback || false } };
    case 'JOB_SEARCH_ERROR':
      return { ...state, jobSearchState: { ...state.jobSearchState, isLoading: false, results: state.jobSearchState.results, error: action.payload, sources: [] } }; // Keep results if any
    case 'SET_JOB_SEARCH_QUERY':
        return { ...state, jobSearchQuery: { ...state.jobSearchQuery, ...action.payload } };
    case 'ADD_RECENT_JOB_SEARCH': {
        const { title, location } = action.payload;
        if (!title || !location) return state;
        const newEntry = { title, location };
        const filtered = state.recentSearches.jobs.filter((item: any) => !(item.title.toLowerCase() === title.toLowerCase() && item.location.toLowerCase() === location.toLowerCase()));
        const newJobs = [newEntry, ...filtered].slice(0, 5);
        localStorage.setItem('recentJobSearches', JSON.stringify(newJobs));
        return { ...state, recentSearches: { ...state.recentSearches, jobs: newJobs } };
    }
    case 'ADD_RECENT_PROFESSION_SEARCH': {
        const term = action.payload;
        if (!term) return state;
        const filtered = state.recentSearches.professions.filter((item: any) => item.toLowerCase() !== term.toLowerCase());
        const newProfessions = [term, ...filtered].slice(0, 5);
        localStorage.setItem('recentProfessionSearches', JSON.stringify(newProfessions));
        return { ...state, recentSearches: { ...state.recentSearches, professions: newProfessions } };
    }
    case 'UPDATE_RESUME_FIELD':
        return { ...state, resumeState: { ...state.resumeState, [action.payload.field]: action.payload.value } };
    case 'UPDATE_RESUME_EXPERIENCE':
        const newExperience = state.resumeState.experience.map(item => item.id === action.payload.id ? { ...item, [action.payload.field]: action.payload.value } : item);
        return { ...state, resumeState: { ...state.resumeState, experience: newExperience } };
    case 'ADD_RESUME_EXPERIENCE':
        return { ...state, resumeState: { ...state.resumeState, experience: [...state.resumeState.experience, { id: Date.now(), company: '', position: '', startDate: '', endDate: '', description: '' }] } };
    case 'REMOVE_RESUME_EXPERIENCE':
        return { ...state, resumeState: { ...state.resumeState, experience: state.resumeState.experience.filter(i => i.id !== action.payload) } };
    case 'UPDATE_RESUME_EDUCATION':
        const newEducation = state.resumeState.education.map(item => item.id === action.payload.id ? { ...item, [action.payload.field]: action.payload.value } : item);
        return { ...state, resumeState: { ...state.resumeState, education: newEducation } };
    case 'ADD_RESUME_EDUCATION':
        return { ...state, resumeState: { ...state.resumeState, education: [...state.resumeState.education, { id: Date.now(), school: '', degree: '', startDate: '', endDate: '' }] } };
    case 'REMOVE_RESUME_EDUCATION':
        return { ...state, resumeState: { ...state.resumeState, education: state.resumeState.education.filter(i => i.id !== action.payload) } };
    case 'SET_RESUME_TEMPLATE':
        return { ...state, resumeState: { ...state.resumeState, selectedTemplate: action.payload } };
    case 'TOGGLE_RESUME_PREVIEW':
        return { ...state, resumeState: { ...state.resumeState, isPreviewMode: action.payload } };
    case 'SET_VIEW_LOADING':
        return { ...state, currentView: 'loading', loadingMessage: null, viewHistory: [...state.viewHistory, 'loading'] };
    case 'UPDATE_LOADING_MSG':
        return { ...state, loadingMessage: action.payload };
    default:
      return state;
  }
};

// 3. Store
const createStore = (reducer: any, initialState: any) => {
  let state = initialState;
  const listeners: any[] = [];
  const getState = () => state;
  const dispatch = (action: any, options = { silent: false }) => {
    state = reducer(state, action);
    if (!options.silent) {
        listeners.forEach(listener => listener(state));
    }
  };
  const subscribe = (listener: any) => {
    listeners.push(listener);
    return () => { const index = listeners.indexOf(listener); if (index > -1) listeners.splice(index, 1); };
  };
  return { getState, dispatch, subscribe };
};

const store = createStore(appReducer, initialState);

// API Wrapper
const callGenAI = async (modelName: string, params: any, retries = 3, initialDelay = 1000) => {
    const ai = getAIClient();
    let currentDelay = initialDelay;

    return apiRateLimiter.add(async () => {
        for (let i = 0; i <= retries; i++) {
            try {
                const response = await ai.models.generateContent({ model: modelName, ...params });
                return response;
            } catch (error: any) {
                const isQuotaError = error.message?.includes('429') || error.status === 429 || error.message?.includes('quota');
                if (isQuotaError) { 
                    console.warn("Quota exceeded. Retrying..."); 
                    await wait(2000); 
                }
                if (i < retries) { 
                    await wait(currentDelay); 
                    currentDelay *= 1.5; 
                    continue; 
                }
                throw error;
            }
        }
    });
};

// Extra translations just in case data.ts doesn't have them
const extraTranslations: any = {
    ar: { findSimilarJobs: "ابحث عن وظائف مماثلة", findingAIJobs: "جاري البحث عن شركات توظيف عبر الذكاء الاصطناعي..." },
    de: { findSimilarJobs: "Ähnliche Jobs finden", findingAIJobs: "Suche nach Arbeitgebern mittels KI..." },
    en: { findSimilarJobs: "Find similar jobs", findingAIJobs: "Searching for employers using AI..." },
    tr: { findSimilarJobs: "Benzer işleri bul", findingAIJobs: "Yapay zeka kullanarak işveren aranıyor..." },
    uk: { findSimilarJobs: "Знайти схожі вакансії", findingAIJobs: "Пошук роботодавців за допомогою ШІ..." }
};

const t = (key: string) => {
    const lang = store.getState().currentLanguage;
    return (translations as any)[lang]?.[key] || extraTranslations[lang]?.[key] || key;
};

// Render Helpers
const renderReadBtn = (text: string) => {
    const safeText = text.replace(/'/g, "&apos;").replace(/"/g, "&quot;");
    return `<button class="read-text-btn" data-text="${safeText}" aria-label="Read text aloud"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg></button>`;
};

const renderMicBtn = (targetInputId: string) => {
    return `<button class="mic-btn" data-target="${targetInputId}" aria-label="Speak answer" type="button"><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg></button>`;
};

const stopSpeaking = () => { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); };
const speakText = (text: string) => {
    stopSpeaking();
    if ('speechSynthesis' in window) {
        const msg = new SpeechSynthesisUtterance();
        msg.text = text;
        const currentLang = store.getState().currentLanguage;
        let langCode = 'de-DE';
        switch(currentLang) { case 'ar': langCode = 'ar-SA'; break; case 'en': langCode = 'en-US'; break; case 'tr': langCode = 'tr-TR'; break; case 'uk': langCode = 'uk-UA'; break; case 'de': langCode = 'de-DE'; break; }
        msg.lang = langCode;
        window.speechSynthesis.speak(msg);
    }
};

const startDictation = (inputId: string) => {
    // @ts-ignore
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) { alert("Browser doesn't support speech recognition."); return; }
    const recognition = new SpeechRecognition();
    const currentLang = store.getState().currentLanguage;
    let langCode = 'de-DE';
     switch(currentLang) { case 'ar': langCode = 'ar-SA'; break; case 'en': langCode = 'en-US'; break; case 'tr': langCode = 'tr-TR'; break; case 'uk': langCode = 'uk-UA'; break; case 'de': langCode = 'de-DE'; break; }
    recognition.lang = langCode;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    const micBtn = document.querySelector(`.mic-btn[data-target="${inputId}"]`);
    micBtn?.classList.add('listening');
    recognition.start();
    recognition.onresult = (event: any) => {
        const speechResult = event.results[0][0].transcript;
        const input = document.getElementById(inputId) as HTMLInputElement;
        if (input) { input.value = speechResult; input.dispatchEvent(new Event('input')); }
        micBtn?.classList.remove('listening');
    };
    recognition.onspeechend = () => { recognition.stop(); micBtn?.classList.remove('listening'); };
    recognition.onerror = (event: any) => { console.error('Speech error', event.error); micBtn?.classList.remove('listening'); };
};

const getLoaderHtml = () => {
  const renderTeeth = (count: number) => {
      let html = '';
      for(let i=0; i<count; i++) {
          const deg = (360/count) * i;
          html += `<div class="tooth" style="transform: rotate(${deg}deg)"></div>`;
      }
      return html;
  };
  return `<div class="gears-container" role="status" aria-label="Loading"><div class="gear-wrapper big"><div class="gear">${renderTeeth(8)}<div class="center"><div class="axle"></div></div></div></div><div class="gear-wrapper small"><div class="gear">${renderTeeth(6)}<div class="center"><div class="axle"></div></div></div></div></div>`;
};

// --- RENDER FUNCTIONS ---

const renderLanguageSwitcher = (state: typeof initialState) => {
    const currentLangName = (translations as any)[state.currentLanguage].langName;
    const otherLangs = Object.keys(translations).filter(lang => lang !== state.currentLanguage);
    const chevronIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="chevron-icon"><path d="m6 9 6 6 6-6"/></svg>`;
    langSwitcherContainer.innerHTML = `<div class="lang-switcher-dropdown"><button class="lang-btn-current">${currentLangName}${chevronIcon}</button><div class="lang-dropdown-content"><ul>${otherLangs.map(lang => `<li><button class="lang-option-btn" data-lang="${lang}">${(translations as any)[lang].langName}</button></li>`).join('')}</ul></div></div>`;
};

const renderHeaderActions = (state: typeof initialState) => {
    if (state.isAdminAuthenticated) {
        headerActionsContainer.innerHTML = `<button id="view-reports-btn" class="btn secondary">${t('viewReports')}</button><button id="logout-btn" class="btn">${t('logout')}</button>`;
    } else {
        headerActionsContainer.innerHTML = `<button id="admin-login-btn" class="btn">${t('adminLogin')}</button>`;
    }
};

const renderTopNav = (state: typeof initialState) => {
    const isRTL = (translations as any)[state.currentLanguage].dir === 'rtl';
    const backButton = `<button id="top-back-btn" class="btn secondary small-btn">${t('back')}</button>`;
    const homeButton = `<button id="top-home-btn" class="btn secondary small-btn">${t('home')}</button>`;
    return `<div class="top-nav-container">${isRTL ? homeButton : backButton}${isRTL ? backButton : homeButton}</div>`;
};

const renderWelcome = (state: typeof initialState) => {
  const titleText = t('welcomeTitle');
  const descText = t('welcomeDesc');
  const mainContentHTML = `<h1>${titleText} ${renderReadBtn(titleText)}</h1><p>${descText} ${renderReadBtn(descText)}</p><div class="welcome-actions"><div id="start-quiz-card" class="action-card primary"><h3>${t('startQuiz')}</h3><p>${t('startQuizDesc')}</p></div><div id="create-cv-card" class="action-card"><h3>${t('createResume')}</h3><p>${t('createResumeDesc')}</p></div><div id="browse-professions-card" class="action-card"><h3>${t('browseProfessions')}</h3><p>${t('browseProfessionsDesc')}</p></div><div id="job-search-card" class="action-card"><h3>${t('searchAvailableJobs')}</h3><p>${t('searchAvailableJobsDesc')}</p></div></div>`;
  const adminExtraContent = state.isAdminAuthenticated ? `<div class="admin-extra-section"><div class="admin-extra-content"><h3>${t('futureProjectTitle')}</h3><p>${t('futureProjectDesc')}</p></div><div class="admin-extra-content"><h3>${t('futureProjectTitle')}</h3><p>${t('futureProjectDesc')}</p></div></div>` : '';
  root.innerHTML = `<div class="page-container"><div class="container welcome-container">${mainContentHTML}${adminExtraContent}</div></div>`;
};

const renderQuizIntro = (state: typeof initialState) => {
    const introTitle = t('quizIntroTitle');
    const introDesc = t('quizIntroDesc');
    root.innerHTML = `<div class="page-container"><div class="container quiz-intro-container">${renderTopNav(state)}<h1>${introTitle} ${renderReadBtn(introTitle)}</h1><p>${introDesc} ${renderReadBtn(introDesc)}</p><button id="start-quiz-now-btn" class="btn">${t('quizIntroStartBtn')}</button></div></div>`;
};

const getNextValidIndex = (currentIndex: number, questions: any[], userAnswersMap: any) => {
    let nextIndex = currentIndex + 1;
    while (nextIndex < questions.length) {
        if (!questions[nextIndex].trigger) return nextIndex;
        const { questionId, values } = questions[nextIndex].trigger;
        if (values.includes(userAnswersMap[questionId])) return nextIndex;
        nextIndex++;
    }
    return -1;
};

const getPreviousValidIndex = (currentIndex: number, questions: any[], userAnswersMap: any) => {
    let prevIndex = currentIndex - 1;
    while (prevIndex >= 0) {
        if (!questions[prevIndex].trigger) return prevIndex;
        const { questionId, values } = questions[prevIndex].trigger;
        if (values.includes(userAnswersMap[questionId])) return prevIndex;
        prevIndex--;
    }
    return -1;
};

const renderQuiz = (state: typeof initialState) => {
  const questions = (quizQuestions as any)[state.currentLanguage];
  if (!questions || questions.length === 0) { root.innerHTML = `<div class="page-container"><div class="container"><p>${t('loading')}</p></div></div>`; return; }
  const question = questions[state.currentQuestionIndex];
  if (!question) { root.innerHTML = `<div class="page-container"><div class="container"><p>${t('errorText')}</p></div></div>`; return; }
  const progress = ((state.currentQuestionIndex) / questions.length) * 100;
  const nextIndex = getNextValidIndex(state.currentQuestionIndex, questions, state.userAnswersMap);
  const isLastQuestion = nextIndex === -1;
  const value = state.userAnswersMap[question.id] || '';
  let questionContent;

  if (question.type === 'text') questionContent = `<div class="quiz-input-group"><label>${question.question}</label><div class="input-wrapper">${question.id === 'name' ? `<input type="text" id="quiz-input" value="${value}" placeholder="${t('answerHere')}">` : `<textarea id="quiz-input" rows="5" placeholder="${t('answerHere')}">${value}</textarea>`}${renderMicBtn('quiz-input')}</div></div>`;
  else if (question.type === 'number') questionContent = `<div class="quiz-input-group"><label>${question.question}</label><div class="input-wrapper"><input type="number" id="quiz-input" value="${value}" placeholder="${t('answerHere')}">${renderMicBtn('quiz-input')}</div></div>`;
  else questionContent = `<div class="options-list">${question.options.map((option: string) => `<button type="button" class="option-text-row ${value === option ? 'selected' : ''}" data-option="${option}"><span class="radio-circle"></span><span class="option-text">${option}</span></button>`).join('')}</div>`;

  root.innerHTML = `<div class="page-container"><div class="container quiz-container">${renderTopNav(state)}<div class="progress-bar"><div class="progress-bar-inner" style="width: ${progress}%"></div></div><p class="question-text">${question.question} ${renderReadBtn(question.question)}</p>${questionContent}<div class="quiz-nav"><button type="button" id="back-btn" class="btn secondary" ${state.currentQuestionIndex === 0 ? 'disabled' : ''}>${t('back')}</button>${isLastQuestion ? `<button type="button" id="finish-btn" class="btn">${t('getResults')}</button>` : `<button type="button" id="next-btn" class="btn">${t('next')}</button>`}</div></div></div>`;
};

const renderLoading = (title: string, desc: string) => {
  root.innerHTML = `<div class="page-container"><div class="container loader-container">${getLoaderHtml()}<h2 class="loading-title">${title}</h2><p class="loading-desc">${desc}</p></div></div>`;
};

const renderResults = async (state: typeof initialState) => {
  const { activeReport: results } = state;
  if (!results) { store.dispatch({ type: 'NAVIGATE_HOME' }); return; }
  const personalitySummaryHtml = await marked.parse(results.personalitySummary);
  const careerAdviceHtml = await marked.parse(results.careerAdvice);
  const cleanPersonality = results.personalitySummary.replace(/[*#]/g, '');
  const cleanAdvice = results.careerAdvice.replace(/[*#]/g, '');

  root.innerHTML = `<div class="page-container"><div class="container results-container">${renderTopNav(state)}<div class="results-header-section"><h1>${t('resultsTitleFor').replace('{name}', results.userName || t('you'))}</h1><p class="results-subtitle">${t('quizIntroDesc')}</p></div><div class="creative-card animate-delay-1"><h2><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg> ${t('personalitySummary')} ${renderReadBtn(cleanPersonality)}</h2><div class="creative-card-content">${personalitySummaryHtml}</div></div><section class="creative-jobs-section animate-delay-2"><h2>${t('recommendedPaths')}</h2><div class="creative-jobs-grid">${results.jobSuggestions.map((job: any) => `<div class="creative-job-card"><div class="job-card-header"><h3>${job.title} ${renderReadBtn(`${job.title}. ${job.description}`)}</h3></div><div class="job-card-body"><p><strong>${t('schemaDescription') || 'Description'}:</strong> ${job.description}</p><div style="margin-top:10px; padding:10px; background:#f0f8ff; border-radius:5px;"><strong>💡 ${t('schemaWhyFit')}:</strong> ${job.whyThisFits || ''}</div><div style="margin-top:10px; padding:10px; background:#fff3e0; border-radius:5px;"><strong>🚀 ${t('schemaNextSteps')}:</strong> ${job.nextSteps || ''}</div></div><div class="job-card-footer"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg><span>${job.details.length > 60 ? job.details.substring(0, 60) + '...' : job.details}</span></div></div>`).join('')}</div></section><div class="creative-card creative-advice-card animate-delay-3" style="margin-top: 3rem;"><h2><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> ${t('careerAdvice')} ${renderReadBtn(cleanAdvice)}</h2><div class="card-content">${careerAdviceHtml}</div></div><div class="results-actions-bar"><button id="print-btn" class="btn secondary">${t('printReport')}</button><button id="save-btn" class="btn" >${t('saveReport')}</button></div></div></div>`;
};

const renderJobSearch = (state: typeof initialState) => {
    const { isLoading, results, error } = state.jobSearchState;
    const { title, location, radius } = state.jobSearchQuery;
    const { jobs } = state.recentSearches;
    
    let recentSearchesHtml = '';
    if (jobs.length > 0) {
        recentSearchesHtml = `<div class="recent-searches"><span>${t('recentSearches')}:</span><div class="recent-tags">${jobs.map((job: any) => `<button class="recent-tag-btn" data-type="job" data-title="${job.title}" data-location="${job.location}">${job.title} in ${job.location}</button>`).join('')}</div></div>`;
    }

    let resultsHtml = '';
    
    // Always show Portals if available, even during loading
    let portalsHtml = '';
    if (results && results.portals) {
        portalsHtml = `<div class="creative-card" style="margin-top:2rem; border-left:5px solid #27ae60;"><h2>${t('jobPortalsTitle')}</h2><div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:1rem;">${results.portals.map((p: any) => `<a href="${p.url}" target="_blank" class="btn secondary" style="justify-content:center; text-align:center;">🔍 ${p.title}</a>`).join('')}</div></div>`;
    }

    let contentHtml = '';

    if (isLoading) {
        contentHtml = `<div class="job-search-container" style="text-align:center; margin-top: 2rem;">${getLoaderHtml()}<p>${t('findingAIJobs')}</p></div>`;
    } else if (error) {
        contentHtml = `<p class="error-message">${error === 'QUOTA_EXCEEDED' ? t('quotaExceededError') : error}</p>`;
    } else if (results && results.opportunities) {
        // CHECK FALLBACK STATUS
        if (state.jobSearchState.isFallback) {
             const warningMsg = state.currentLanguage === 'ar' ? 'خدمة الذكاء الاصطناعي مشغولة حالياً (تجاوز الحصة). إليك روابط البحث المباشرة:' : 
                                state.currentLanguage === 'de' ? 'KI-Dienst ist derzeit ausgelastet (Quote überschritten). Hier sind direkte Suchlinks:' :
                                'AI service is busy (Quota exceeded). Here are direct search links:';
             
             contentHtml = `<div class="creative-card" style="margin-top:1rem; border-left: 5px solid #f39c12; background: #fffdf0;"><p style="color:#d35400; font-weight:bold; margin:0;">⚠️ ${warningMsg}</p></div>`;
        } else if (results.opportunities.length > 0) {
            contentHtml = `<div class="creative-jobs-section" style="margin-top:2rem;"><h2>${t('directCompanyTitle')}</h2><div class="creative-jobs-grid">${results.opportunities.map((emp: any) => {
                 const similarBtn = `<button class="btn secondary small-btn find-similar-btn" style="margin-top:0.5rem; width:100%; justify-content:center;" data-desc="${emp.description}" data-title="${state.jobSearchQuery.title}">${t('findSimilarJobs')}</button>`;
                 return `<div class="creative-job-card opportunity-card"><div class="job-card-header" style="background:linear-gradient(135deg, #2980b9 0%, #2c3e50 100%)"><h3>${emp.name}</h3><span class="opp-badge badge-direct">Employer</span></div><div class="job-card-body"><p style="margin-bottom:0.5rem; color:#555;">${emp.description || 'Top Employer'}</p><div style="margin-top:auto;"><a href="${emp.careerUrl}" target="_blank" class="btn small-btn" style="width:100%; justify-content:center;">${t('visitSite')} &rarr;</a>${similarBtn}</div></div></div>`;
            }).join('')}</div></div>`;
        } else {
             contentHtml = `<div class="creative-card" style="margin-top:1rem;"><p>${t('noJobsFound')}</p></div>`;
        }
    } else if (results && !isLoading) {
         contentHtml = `<p style="margin-top: 2rem;">${t('noJobsFound')}</p>`;
    }

    resultsHtml = portalsHtml + contentHtml;

    root.innerHTML = `<div class="page-container"><div class="container job-search-container">${renderTopNav(state)}<h1>${t('searchAvailableJobs')}</h1><p>${t('jobSearchDesc')}</p><div class="job-search-form" style="display:flex; flex-direction:column; gap:1rem; margin-bottom:2rem;"><input type="text" id="job-title-input" placeholder="${t('jobTitlePlaceholder')}" value="${title}"><input type="text" id="job-location-input" placeholder="${t('locationPlaceholder')}" value="${location}"><div class="radius-control"><label for="radius-slider">${t('radiusLabel')} <span id="radius-value">${radius}</span> km</label><input type="range" id="radius-slider" min="5" max="100" step="5" value="${radius}"></div><button id="perform-job-search-btn" class="btn" ${isLoading ? 'disabled' : ''}>${isLoading ? '...' : t('search')}</button>${recentSearchesHtml}</div><div id="job-search-results-container">${resultsHtml}</div></div></div>`;
};

const renderResumePreview = (state: typeof initialState) => {
    const { resumeState } = state;
    const { fullName, jobTitle, email, phone, address, summary, skills, experience, education, selectedTemplate, photo } = resumeState;

    const skillsList = skills ? skills.split(',').map((s: string) => `<li>${s.trim()}</li>`).join('') : '';

    const sidebarContent = `
        <div class="resume-avatar">
            ${photo ? `<img src="${URL.createObjectURL(photo)}" alt="Profile">` : `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 24 24" fill="none" stroke="#ccc" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`}
        </div>
        <div class="resume-contact">
            <h3>${t('contact') || 'Contact'}</h3>
            ${email ? `<p>✉️ ${email}</p>` : ''}
            ${phone ? `<p>📞 ${phone}</p>` : ''}
            ${address ? `<p>📍 ${address}</p>` : ''}
        </div>
        <div class="resume-skills-section">
            <h3>${t('skills') || 'Skills'}</h3>
            <ul>${skillsList}</ul>
        </div>
    `;

    const mainContent = `
        <div class="resume-header">
            <h1>${fullName || t('resumeFullName')}</h1>
            <h2>${jobTitle || t('resumeJobTitle')}</h2>
            <p class="resume-summary">${summary || t('resumeSummary')}</p>
        </div>
        <div class="resume-body-section">
            <h3>${t('resumeExperience')}</h3>
            ${experience.map((exp: any) => `
                <div class="resume-item">
                    <h4>${exp.position} ${exp.company ? `at ${exp.company}` : ''}</h4>
                    <p class="resume-meta">${exp.startDate} - ${exp.endDate}</p>
                    <p>${exp.description}</p>
                </div>
            `).join('')}
        </div>
        <div class="resume-body-section">
            <h3>${t('resumeEducation')}</h3>
            ${education.map((edu: any) => `
                <div class="resume-item">
                    <h4>${edu.degree}</h4>
                    <p class="resume-meta">${edu.school}, ${edu.startDate} - ${edu.endDate}</p>
                </div>
            `).join('')}
        </div>
    `;

    if (selectedTemplate === 'classic') {
        return `
            <div class="resume-paper template-classic">
                <div class="resume-header">
                    <h1>${fullName || 'Your Name'}</h1>
                    <h2>${jobTitle || 'Job Title'}</h2>
                    <div style="display:flex; justify-content:center; gap:15px; margin-top:10px; font-size:0.9rem;">
                        ${email ? `<span>${email}</span>` : ''}
                        ${phone ? `<span>${phone}</span>` : ''}
                        ${address ? `<span>${address}</span>` : ''}
                    </div>
                </div>
                <hr/>
                <div class="resume-body-section">
                    <h3>Summary</h3>
                    <p>${summary}</p>
                </div>
                <div class="resume-body-section">
                    <h3>Experience</h3>
                    ${experience.map((exp: any) => `
                        <div class="resume-item">
                            <div style="display:flex; justify-content:space-between;">
                                <strong>${exp.position}</strong>
                                <span>${exp.startDate} - ${exp.endDate}</span>
                            </div>
                            <div style="font-style:italic;">${exp.company}</div>
                            <p>${exp.description}</p>
                        </div>
                    `).join('')}
                </div>
                <div class="resume-body-section">
                    <h3>Education</h3>
                    ${education.map((edu: any) => `
                        <div class="resume-item">
                            <strong>${edu.degree}</strong>, ${edu.school} (${edu.startDate} - ${edu.endDate})
                        </div>
                    `).join('')}
                </div>
                <div class="resume-body-section">
                    <h3>Skills</h3>
                    <p>${skills}</p>
                </div>
            </div>
        `;
    }

    return `
        <div class="resume-paper template-${selectedTemplate}">
            <div class="resume-sidebar">
                ${sidebarContent}
            </div>
            <div class="resume-main">
                ${mainContent}
            </div>
        </div>
    `;
};

const renderResumeCreator = (state: typeof initialState) => {
    const { resumeState } = state;
    
    // PREVIEW MODE
    if (resumeState.isPreviewMode) {
        root.innerHTML = `
            <div class="page-container">
                <div class="container" style="max-width: 1000px;">
                    ${renderTopNav(state)}
                    <h1>${t('resumeTitle')} - Preview</h1>
                    <div class="preview-controls" style="margin-bottom: 2rem; display: flex; gap: 1rem; justify-content: center; flex-wrap: wrap;">
                        <button id="edit-resume-btn" class="btn secondary">${t('resumeEdit')}</button>
                        <button id="print-resume-btn" class="btn accent-btn">${t('resumeDownloadPDF')}</button>
                    </div>
                    <div class="resume-preview-wrapper" style="border:1px solid #ddd; background:#555; padding:20px; overflow:auto; display: flex; justify-content: center;">
                        ${renderResumePreview(state)}
                    </div>
                </div>
            </div>
        `;
        return;
    }

    // EDIT MODE
    const experienceFields = resumeState.experience.map((exp: any) => `
        <div class="card-like">
            <div class="form-row">
                <div class="input-group"><label>${t('resumeCompany')}</label><input type="text" class="resume-exp-input" data-id="${exp.id}" data-field="company" value="${exp.company}" placeholder="Company Name"></div>
                <div class="input-group"><label>${t('resumePosition')}</label><input type="text" class="resume-exp-input" data-id="${exp.id}" data-field="position" value="${exp.position}" placeholder="Job Title"></div>
            </div>
            <div class="form-row">
                <div class="input-group"><label>${t('resumeDateStart')}</label><input type="text" class="resume-exp-input" data-id="${exp.id}" data-field="startDate" value="${exp.startDate}" placeholder="YYYY"></div>
                <div class="input-group"><label>${t('resumeDateEnd')}</label><input type="text" class="resume-exp-input" data-id="${exp.id}" data-field="endDate" value="${exp.endDate}" placeholder="Present"></div>
            </div>
            <div class="input-group"><label>${t('resumeDescription')}</label><textarea class="resume-exp-input" data-id="${exp.id}" data-field="description" rows="3">${exp.description}</textarea></div>
            <button class="btn secondary remove-exp-btn small-btn" data-id="${exp.id}" style="margin-top:10px;">${t('remove')}</button>
        </div>
    `).join('');

    const educationFields = resumeState.education.map((edu: any) => `
        <div class="card-like">
            <div class="form-row">
                <div class="input-group"><label>${t('resumeSchool')}</label><input type="text" class="resume-edu-input" data-id="${edu.id}" data-field="school" value="${edu.school}" placeholder="University / School"></div>
                <div class="input-group"><label>${t('resumeDegree')}</label><input type="text" class="resume-edu-input" data-id="${edu.id}" data-field="degree" value="${edu.degree}" placeholder="Degree / Certificate"></div>
            </div>
            <div class="form-row">
                <div class="input-group"><label>${t('resumeDateStart')}</label><input type="text" class="resume-edu-input" data-id="${edu.id}" data-field="startDate" value="${edu.startDate}" placeholder="YYYY"></div>
                <div class="input-group"><label>${t('resumeDateEnd')}</label><input type="text" class="resume-edu-input" data-id="${edu.id}" data-field="endDate" value="${edu.endDate}" placeholder="YYYY"></div>
            </div>
            <button class="btn secondary remove-edu-btn small-btn" data-id="${edu.id}" style="margin-top:10px;">${t('remove')}</button>
        </div>
    `).join('');

    const templateOptions = `
        <div class="template-selector">
            <div class="template-option ${resumeState.selectedTemplate === 'modern' ? 'selected' : ''}" data-template="modern">
                <div class="template-preview modern"></div><span>${t('templateModern')}</span>
            </div>
            <div class="template-option ${resumeState.selectedTemplate === 'classic' ? 'selected' : ''}" data-template="classic">
                <div class="template-preview classic"></div><span>${t('templateClassic')}</span>
            </div>
            <div class="template-option ${resumeState.selectedTemplate === 'creative' ? 'selected' : ''}" data-template="creative">
                <div class="template-preview creative"></div><span>${t('templateCreative')}</span>
            </div>
        </div>
    `;

    root.innerHTML = `
        <div class="page-container">
            <div class="container resume-builder-container" style="max-width: 800px;">
                ${renderTopNav(state)}
                <h1>${t('resumeTitle')}</h1>
                <p>${t('resumeDesc')}</p>
                
                <div class="resume-form-full">
                    <div class="resume-section">
                        <h3>${t('resumeSelectTemplate')}</h3>
                        ${templateOptions}
                    </div>

                    <div class="resume-section">
                        <h3>${t('resumePersonalInfo')}</h3>
                        <div class="input-group" style="margin-bottom:1rem;"><label>${t('resumeFullName')}</label><input type="text" class="resume-input" data-field="fullName" value="${resumeState.fullName}" placeholder="John Doe"></div>
                        <div class="input-group" style="margin-bottom:1rem;"><label>${t('resumeJobTitle')}</label><input type="text" class="resume-input" data-field="jobTitle" value="${resumeState.jobTitle}" placeholder="Software Engineer"></div>
                        <div class="form-row">
                            <div class="input-group"><label>${t('resumeEmail')}</label><input type="email" class="resume-input" data-field="email" value="${resumeState.email}" placeholder="email@example.com"></div>
                            <div class="input-group"><label>${t('resumePhone')}</label><input type="text" class="resume-input" data-field="phone" value="${resumeState.phone}" placeholder="+49 123 456789"></div>
                        </div>
                        <div class="input-group" style="margin-bottom:1rem;"><label>${t('resumeAddress')}</label><input type="text" class="resume-input" data-field="address" value="${resumeState.address}" placeholder="Berlin, Germany"></div>
                        <div class="input-group"><label>${t('resumeSummary')}</label><textarea class="resume-input" data-field="summary" rows="4">${resumeState.summary}</textarea></div>
                    </div>

                    <div class="resume-section">
                        <h3>${t('resumeExperience')}</h3>
                        ${experienceFields}
                        <button id="add-exp-btn" class="btn secondary" style="width:100%">${t('resumeAddExperience')}</button>
                    </div>

                    <div class="resume-section">
                        <h3>${t('resumeEducation')}</h3>
                        ${educationFields}
                        <button id="add-edu-btn" class="btn secondary" style="width:100%">${t('resumeAddEducation')}</button>
                    </div>

                    <div class="resume-section">
                        <h3>${t('resumeSkills')}</h3>
                        <div class="input-group"><label>${t('resumeSkills')}</label><textarea class="resume-input" data-field="skills" rows="3" placeholder="${t('resumeSkillsPlaceholder')}">${resumeState.skills}</textarea></div>
                    </div>

                    <button id="preview-resume-btn" class="btn large-btn" style="width:100%; margin-top:2rem; font-size: 1.1rem; padding: 1rem;">${t('resumeGenerateBtn')}</button>
                </div>
            </div>
        </div>
    `;
};

const renderProfessionsList = (state: typeof initialState) => {
    const { isLoading, results, error } = state.professionsAIState;
    const { professions: recentProfessions } = state.recentSearches;
    let recentSearchesHtml = recentProfessions.length > 0 ? `<div class="recent-searches"><span>${t('recentSearches')}:</span><div class="recent-tags">${recentProfessions.map((term: string) => `<button class="recent-tag-btn" data-type="profession" data-term="${term}">${term}</button>`).join('')}</div></div>` : '';
    let html = `<div class="page-container"><div class="container professions-container">${renderTopNav(state)}<h1>${t('browseProfessions')}</h1><div class="professions-controls" style="display:flex; flex-direction: column; gap:0.5rem; margin-bottom:2rem;"><div style="display:flex; gap:0.5rem;"><input type="search" id="search-professions" placeholder="${t('searchPlaceholder')}" value="${state.professionsSearchTerm}"><button id="ai-search-btn" class="btn" style="white-space:nowrap;">${t('searchOnline')}</button></div>${recentSearchesHtml}</div><div id="professions-grid" class="creative-jobs-grid">`;
    
    if (isLoading) { html += `<div style="grid-column: 1/-1; text-align: center;">${getLoaderHtml()}<p>${t('loadingAIResults')}</p></div>`; } 
    else if (error) { html += `<div style="grid-column: 1/-1;"><p class="error-message">${error}</p></div>`; } 
    else if (results && results.length > 0) {
        html += results.map((p: any) => `<div class="creative-job-card"><div class="job-card-header"><h3>${p.title}</h3></div><div class="job-card-body"><p>${p.description}</p><br><strong>${t('type') || 'Type'}:</strong> ${p.type}</div><div class="job-card-footer"><a href="${p.url}" target="_blank" class="btn small-btn" style="width:100%; justify-content:center;">${t('viewOnBerufenet')} &rarr;</a></div></div>`).join('');
    } else { html += `<p style="grid-column: 1/-1; text-align: center;">${t('noAIResults')}</p>`; }
    html += `</div></div></div>`;
    root.innerHTML = html;
};

const renderSavedResultsList = (state: typeof initialState) => {
    // Simplified for restoration
    root.innerHTML = `<div class="page-container"><div class="container saved-reports-container">${renderTopNav(state)}<h1>${t('savedReportsTitle')}</h1><p>Stored Reports (Restoring...)</p></div></div>`;
};

const renderAdminLogin = (state: typeof initialState) => {
    root.innerHTML = `<div class="page-container login-page-wrapper"><div class="container admin-login-container">${renderTopNav(state)}<h1>${t('login')}</h1><form id="login-form" class="login-form"><div class="input-group-glass"><input type="text" id="username" required autocomplete="off"><label for="username">${t('username')}</label></div><div class="input-group-glass"><input type="password" id="password" required><label for="password">${t('password')}</label></div><button type="submit" class="btn login-btn">${t('login')}</button></form>${state.loginError ? `<p class="error-message glass-error">${state.loginError}</p>` : ''}</div></div>`;
};

const renderGenerationError = (state: typeof initialState) => {
    // Handle Quota error specifically
    const isQuota = state.generationError?.includes('429') || state.generationError?.includes('quota');
    const msg = isQuota 
        ? t('quotaExceededError') 
        : (state.generationError || t('errorText'));

    root.innerHTML = `<div class="page-container"><div class="container error-container">${renderTopNav(state)}<div style="text-align: center; margin-bottom: 1rem;"><svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg></div><h2 style="text-align: center;">${t('errorText')}</h2><p style="text-align: center;">${msg}</p><div style="display: flex; justify-content: center; margin-top: 2rem;"><button id="top-home-btn" class="btn">${t('home')}</button></div></div></div>`;
};

// API LOGIC
export const getLiveJobs = async (jobTitle: string, location: string, radius: number) => {
    // CRITICAL GUARD: Prevent running if already loading to stop "repeat search quickly" errors
    if (store.getState().jobSearchState.isLoading) {
        console.warn("Job search already in progress. Skipping.");
        return;
    }

    const CACHE_KEY = `job_search_v15_${jobTitle.trim().toLowerCase()}_${location.trim().toLowerCase()}_${radius}`;
    const cachedResult = getCachedData(CACHE_KEY);
    if (cachedResult) {
        store.dispatch({ type: 'JOB_SEARCH_SUCCESS', payload: cachedResult });
        store.dispatch({ type: 'ADD_RECENT_JOB_SEARCH', payload: { title: jobTitle, location } });
        return;
    }

    // 1. GENERATE DETERMINISTIC SEARCH URLS (Always Correct, No API needed)
    const encodedTitle = encodeURIComponent(jobTitle);
    const encodedLocation = encodeURIComponent(location);
    
    const portalLinks = [
        {
            title: "Bundesagentur für Arbeit (Official)",
            url: `https://www.arbeitsagentur.de/jobsuche/suche?angebotsart=1&was=${encodedTitle}&wo=${encodedLocation}&umkreis=${radius}`,
        },
        {
            title: "StepStone.de",
            url: `https://www.stepstone.de/jobs/${encodedTitle}/in-${encodedLocation}?radius=${radius}`,
        },
        {
            title: "Indeed.de",
            url: `https://de.indeed.com/Jobs?q=${encodedTitle}&l=${encodedLocation}&radius=${radius}`,
        },
        {
            title: "LinkedIn Jobs",
            url: `https://www.linkedin.com/jobs/search?keywords=${encodedTitle}&location=${encodedLocation}`,
        }
    ];

    // DISPATCH START WITH INITIAL PORTAL LINKS TO SHOW IMMEDIATELY
    store.dispatch({ 
        type: 'JOB_SEARCH_START', 
        payload: { 
            initialResults: { portals: portalLinks, opportunities: [] } 
        } 
    });

    try {
        // 2. ASK AI FOR TOP EMPLOYERS IN THE AREA (Grounded)
        const prompt = `
        ROLE: German Recruitment Expert.
        TASK: Identify exactly 3 major companies or organizations located in or near '${location}' that typically hire '${jobTitle}' professionals.
        
        STRICT RULES:
        1. Only return real companies existing in ${location}.
        2. Provide the direct URL to their "Karriere" (Career) page.
        3. Do NOT invent specific job ads. Just list the employers.
        
        OUTPUT JSON:
        {
            "employers": [
                {
                    "name": "Company Name",
                    "description": "Short description (e.g. 'Software House' or 'Hospital')",
                    "careerUrl": "https://..."
                }
            ]
        }
        `;

        const response = await callGenAI('gemini-3-flash-preview', { 
            contents: prompt, 
            config: { 
                tools: [{googleSearch: {}}] 
            } 
        });
        
        const text = response.text || "{}";
        const jsonStart = text.indexOf('{');
        const jsonEnd = text.lastIndexOf('}');
        let aiData = { employers: [] };
        
        if (jsonStart !== -1 && jsonEnd !== -1) {
            try {
                aiData = JSON.parse(text.substring(jsonStart, jsonEnd + 1));
            } catch (e) { console.error("JSON Parse Error", e); }
        }

        const payload = { 
            results: { 
                opportunities: (aiData.employers || []).slice(0, 3), // Mapped to employers
                portals: portalLinks
            }, 
            sources: [],
            isFallback: false
        }; 
        
        setCachedData(CACHE_KEY, payload);
        store.dispatch({ type: 'JOB_SEARCH_SUCCESS', payload });
        store.dispatch({ type: 'ADD_RECENT_JOB_SEARCH', payload: { title: jobTitle, location } });
    } catch (error: any) {
        console.error("Job Search AI Error:", error);
        
        // FALLBACK: If API fails (429 or otherwise), STILL return the portal links!
        // This solves the user's problem by ensuring they always get results (links) even if quota is hit.
        const fallbackPayload = {
            results: {
                opportunities: [], // No AI suggestions due to error
                portals: portalLinks // BUT links always work!
            },
            sources: [],
            isFallback: true // Flag to tell UI to show "AI Busy" message
        };
        
        // We don't cache fallback results to allow retrying AI later
        store.dispatch({ type: 'JOB_SEARCH_SUCCESS', payload: fallbackPayload });
        store.dispatch({ type: 'ADD_RECENT_JOB_SEARCH', payload: { title: jobTitle, location } });
    }
};

const performBerufenetSearch = async (term: string) => {
    store.dispatch({ type: 'PROFESSIONS_AI_SEARCH_START' });
    try {
        const prompt = `Identify 3-5 specific official German job titles related to "${term}". Return JSON: { "professions": [{ "title": "German Title", "description": "Short summary", "type": "Ausbildung/Studium", "url": "https://www.google.com/search?q=berufenet+TITLE" }] }`;
        const response = await callGenAI('gemini-3-flash-preview', { contents: prompt });
        const text = response.text || "";
        const data = JSON.parse(text.substring(text.indexOf('{'), text.lastIndexOf('}') + 1));
        store.dispatch({ type: 'PROFESSIONS_AI_SEARCH_SUCCESS', payload: data.professions });
        store.dispatch({ type: 'ADD_RECENT_PROFESSION_SEARCH', payload: term });
    } catch (error: any) {
        store.dispatch({ type: 'PROFESSIONS_AI_SEARCH_ERROR', payload: error.message });
    }
};

const getAIResults = async () => {
  store.dispatch({ type: 'SET_VIEW_LOADING' });
  const state = store.getState();
  const schema = {
    type: Type.OBJECT,
    properties: {
      userName: { type: Type.STRING },
      personalitySummary: { type: Type.STRING },
      jobSuggestions: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { title: { type: Type.STRING }, description: { type: Type.STRING }, details: { type: Type.STRING }, whyThisFits: { type: Type.STRING }, nextSteps: { type: Type.STRING } }, required: ["title", "description", "details", "whyThisFits", "nextSteps"] } },
      careerAdvice: { type: Type.STRING },
    },
    required: ["userName", "personalitySummary", "jobSuggestions", "careerAdvice"],
  };
  const questions = (quizQuestions as any)[state.currentLanguage];
  let formattedAnswers = '';
  Object.keys(state.userAnswersMap).forEach(key => { const q = questions.find((q: any) => q.id === key); if (q) formattedAnswers += `${q.question}: ${state.userAnswersMap[key]}\n`; });

  try {
    // SWITCHED TO gemini-3-flash-preview TO FIX QUOTA ERRORS
    const response = await callGenAI('gemini-3-flash-preview', {
        contents: `${t('promptIntro')}\n${formattedAnswers}\n\n${t('promptInstruction')}`,
        config: { responseMimeType: "application/json", responseSchema: schema, systemInstruction: t('systemInstruction') }
    });
    const resultJson = JSON.parse(response.text!.replace(/```json/g, '').replace(/```/g, '').trim());
    resultJson.savedDate = new Date().toISOString();
    store.dispatch({ type: 'SET_ACTIVE_REPORT', payload: { report: resultJson, isNew: true } });
  } catch(error: any) {
    store.dispatch({ type: 'GENERATION_ERROR', payload: error.message });
  }
};

const renderApp = (state: typeof initialState) => {
  stopSpeaking(); 
  headerTitle.textContent = t('headerTitle');
  footerText.textContent = t('footerText');
  renderLanguageSwitcher(state);
  renderHeaderActions(state);

  switch (state.currentView) {
    case 'quizIntro': renderQuizIntro(state); break;
    case 'quiz': renderQuiz(state); break;
    case 'loading': renderLoading(state.loadingMessage || t('loadingTitle'), t('loadingDesc')); break;
    case 'results': renderResults(state); break;
    case 'generationError': renderGenerationError(state); break;
    case 'professionsList': renderProfessionsList(state); break;
    case 'jobSearch': renderJobSearch(state); break;
    case 'resumeCreator': renderResumeCreator(state); break;
    case 'savedResultsList': renderSavedResultsList(state); break;
    case 'adminLogin': renderAdminLogin(state); break;
    default: renderWelcome(state); break;
  }
};

function initEventListeners() {
    const debouncedGetLiveJobs = debounce(() => {
        const title = (document.getElementById('job-title-input') as HTMLInputElement)?.value;
        const loc = (document.getElementById('job-location-input') as HTMLInputElement)?.value;
        const radius = (document.getElementById('radius-slider') as HTMLInputElement)?.value;
        if (title && title.length > 2 && loc && loc.length > 2) getLiveJobs(title, loc, parseInt(radius));
    }, 4000); // Increased debounce to 4 seconds to stop quick repeat searches

    document.body.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const state = store.getState();

        if (target.closest('.lang-btn-current')) { document.querySelector('.lang-switcher-dropdown')?.classList.toggle('open'); return; }
        const langBtn = target.closest('.lang-option-btn') as HTMLElement;
        if (langBtn) { store.dispatch({ type: 'SET_LANGUAGE', payload: langBtn.dataset.lang }); return; }
        if (!target.closest('.lang-switcher-dropdown')) { document.querySelector('.lang-switcher-dropdown')?.classList.remove('open'); }

        if (target.closest('#header-title') || target.closest('#top-home-btn')) { store.dispatch({ type: 'NAVIGATE_HOME' }); return; }
        if (target.closest('#top-back-btn')) { store.dispatch({ type: 'NAVIGATE_BACK' }); return; }
        
        if (target.closest('#start-quiz-card') || target.closest('#start-quiz-now-btn')) { state.currentView === 'welcome' ? store.dispatch({ type: 'NAVIGATE_TO_QUIZ_INTRO' }) : store.dispatch({ type: 'START_QUIZ' }); return; }
        if (target.closest('#create-cv-card') || target.closest('#create-cv-btn')) { store.dispatch({ type: 'NAVIGATE_TO', payload: 'resumeCreator' }); return; }
        if (target.closest('#browse-professions-card')) { store.dispatch({ type: 'NAVIGATE_TO', payload: 'professionsList' }); return; }
        if (target.closest('#job-search-card')) { store.dispatch({ type: 'NAVIGATE_TO', payload: 'jobSearch' }); return; }
        
        if (target.closest('#admin-login-btn')) { store.dispatch({ type: 'NAVIGATE_TO', payload: 'adminLogin' }); return; }
        if (target.closest('#logout-btn')) { store.dispatch({ type: 'LOGOUT' }); return; }

        if (target.closest('.find-similar-btn')) {
            const btn = target.closest('.find-similar-btn') as HTMLElement;
            const desc = btn.dataset.desc;
            const currentTitle = btn.dataset.title || '';
            const locationInput = document.getElementById('job-location-input') as HTMLInputElement;
            const location = locationInput?.value || state.jobSearchQuery.location;
            const radiusInput = document.getElementById('radius-slider') as HTMLInputElement;
            const radius = parseInt(radiusInput?.value || '20');

            if (desc) {
                // Smart combination: "Title Description"
                const newTitle = `${currentTitle} ${desc}`.trim();
                
                // Update input
                const titleInput = document.getElementById('job-title-input') as HTMLInputElement;
                if (titleInput) titleInput.value = newTitle;
                
                // Dispatch update to state
                store.dispatch({ type: 'SET_JOB_SEARCH_QUERY', payload: { title: newTitle } }, { silent: true });
                
                // Trigger search
                getLiveJobs(newTitle, location, radius);
            }
            return;
        }

        // --- Resume Builder Listeners ---
        if (target.closest('#add-exp-btn')) { store.dispatch({ type: 'ADD_RESUME_EXPERIENCE' }); return; }
        if (target.closest('#add-edu-btn')) { store.dispatch({ type: 'ADD_RESUME_EDUCATION' }); return; }
        const removeExpBtn = target.closest('.remove-exp-btn') as HTMLElement;
        if (removeExpBtn) { store.dispatch({ type: 'REMOVE_RESUME_EXPERIENCE', payload: parseInt(removeExpBtn.dataset.id!) }); return; }
        const removeEduBtn = target.closest('.remove-edu-btn') as HTMLElement;
        if (removeEduBtn) { store.dispatch({ type: 'REMOVE_RESUME_EDUCATION', payload: parseInt(removeEduBtn.dataset.id!) }); return; }
        
        const templateOption = target.closest('.template-option') as HTMLElement;
        if (templateOption) { store.dispatch({ type: 'SET_RESUME_TEMPLATE', payload: templateOption.dataset.template }); return; }

        if (target.id === 'preview-resume-btn') { store.dispatch({ type: 'TOGGLE_RESUME_PREVIEW', payload: true }); return; }
        if (target.id === 'edit-resume-btn') { store.dispatch({ type: 'TOGGLE_RESUME_PREVIEW', payload: false }); return; }
        if (target.closest('#print-resume-btn')) { window.print(); return; }
        // --------------------------------

        if (target.closest('#back-btn')) {
            const questions = (quizQuestions as any)[state.currentLanguage];
            const prevIndex = getPreviousValidIndex(state.currentQuestionIndex, questions, state.userAnswersMap);
            if (prevIndex !== -1) {
                store.dispatch({ type: 'SET_QUESTION_INDEX', payload: prevIndex });
            }
            return;
        }

        const optionRow = target.closest('.option-text-row') as HTMLElement;
        if (optionRow) { document.querySelectorAll('.option-text-row.selected').forEach(b => b.classList.remove('selected')); optionRow.classList.add('selected'); return; }
        if (target.closest('#next-btn')) { 
            const q = (quizQuestions as any)[state.currentLanguage][state.currentQuestionIndex];
            let val = '';
            if (q.type === 'text' || q.type === 'number') { val = (document.getElementById('quiz-input') as HTMLInputElement)?.value; } 
            else { val = (document.querySelector('.option-text-row.selected') as HTMLElement)?.dataset.option || ''; }
            if (val) {
                store.dispatch({ type: 'SET_USER_ANSWERS', payload: { answers: [...state.userAnswers], mapUpdate: { ...state.userAnswersMap, [q.id]: val }, name: q.id === 'name' ? val : state.userName, age: q.id === 'age' ? val : state.userAge }});
                store.dispatch({ type: 'SET_QUESTION_INDEX', payload: getNextValidIndex(state.currentQuestionIndex, (quizQuestions as any)[state.currentLanguage], { ...state.userAnswersMap, [q.id]: val }) });
            }
            return;
        }
        if (target.closest('#finish-btn')) { getAIResults(); return; }
        if (target.closest('#perform-job-search-btn')) {
            const title = (document.getElementById('job-title-input') as HTMLInputElement).value;
            const loc = (document.getElementById('job-location-input') as HTMLInputElement).value;
            const radius = (document.getElementById('radius-slider') as HTMLInputElement).value;
            if (title && loc) getLiveJobs(title, loc, parseInt(radius));
            return;
        }
        if (target.closest('#ai-search-btn')) { const term = (document.getElementById('search-professions') as HTMLInputElement).value; if (term) performBerufenetSearch(term); return; }
        const recentTag = target.closest('.recent-tag-btn') as HTMLElement;
        if (recentTag) {
            if (recentTag.dataset.type === 'job') {
                store.dispatch({ type: 'SET_JOB_SEARCH_QUERY', payload: { title: recentTag.dataset.title, location: recentTag.dataset.location } }, { silent: true });
                getLiveJobs(recentTag.dataset.title!, recentTag.dataset.location!, 20);
            } else if (recentTag.dataset.type === 'profession') {
                store.dispatch({ type: 'SET_PROFESSIONS_STATE', payload: { searchTerm: recentTag.dataset.term, page: 1 } }, { silent: true });
                performBerufenetSearch(recentTag.dataset.term!);
            }
            return;
        }
        const readBtn = target.closest('.read-text-btn') as HTMLElement;
        if (readBtn && readBtn.dataset.text) { speakText(readBtn.dataset.text); return; }
        const mic = target.closest('.mic-btn') as HTMLElement;
        if (mic) { startDictation(mic.dataset.target!); return; }
    });

    document.body.addEventListener('input', (e) => {
        const target = e.target as HTMLInputElement;
        if (target.id === 'radius-slider') { document.getElementById('radius-value')!.textContent = target.value; store.dispatch({ type: 'SET_JOB_SEARCH_QUERY', payload: { radius: target.value } }, { silent: true }); }
        if (target.id === 'job-title-input') { store.dispatch({ type: 'SET_JOB_SEARCH_QUERY', payload: { title: target.value } }, { silent: true }); debouncedGetLiveJobs(); }
        if (target.id === 'job-location-input') { store.dispatch({ type: 'SET_JOB_SEARCH_QUERY', payload: { location: target.value } }, { silent: true }); debouncedGetLiveJobs(); }
        
        // --- Resume Input Listeners ---
        if (target.classList.contains('resume-input')) {
            store.dispatch({ type: 'UPDATE_RESUME_FIELD', payload: { field: target.dataset.field, value: target.value } }, { silent: true });
        }
        if (target.classList.contains('resume-exp-input')) {
            store.dispatch({ type: 'UPDATE_RESUME_EXPERIENCE', payload: { id: parseInt(target.dataset.id!), field: target.dataset.field, value: target.value } }, { silent: true });
        }
        if (target.classList.contains('resume-edu-input')) {
            store.dispatch({ type: 'UPDATE_RESUME_EDUCATION', payload: { id: parseInt(target.dataset.id!), field: target.dataset.field, value: target.value } }, { silent: true });
        }
    });
}

const initApp = () => {
    initEventListeners();
    store.subscribe(renderApp);
    renderApp(store.getState());
};

initApp();