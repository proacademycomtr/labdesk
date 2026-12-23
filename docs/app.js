(function () {
  'use strict';

  var DOWNLOAD_BASE = 'https://github.com/proacademycomtr/prodesk/releases/latest/download/';
  var ASSETS = {
    'teacher-win': 'ProDesk-Teacher-Windows-x64.exe',
    'teacher-mac-arm': 'ProDesk-Teacher-macOS-arm64.dmg',
    'teacher-mac-intel': 'ProDesk-Teacher-macOS-x64.dmg',
    'teacher-linux-appimage': 'ProDesk-Teacher-Linux-x64.AppImage',
    'teacher-linux-deb': 'ProDesk-Teacher-Linux-x64.deb',
    'student-win': 'ProDesk-Student-Windows-x64.exe',
    'student-mac-arm': 'ProDesk-Student-macOS-arm64.dmg',
    'student-mac-intel': 'ProDesk-Student-macOS-x64.dmg',
    'student-linux-appimage': 'ProDesk-Student-Linux-x64.AppImage',
    'student-linux-deb': 'ProDesk-Student-Linux-x64.deb'
  };

  // Set these URLs after the store listings go live. Leave empty to show "Coming soon".
  var PLAY_STORE_URL = '';
  var APP_STORE_URL = '';

  var I18N = {
    tr: {
      site_title_home: 'ProDesk — Sınıf Yönetimi',
      site_title_student: 'ProDesk Student — Öğrenci Kurulumu',
      nav_download: 'İndir',
      nav_student_page: 'Öğrenci Sayfası',
      nav_help: 'Nasıl Çalışır?',
      nav_github: 'GitHub',
      hero_badge: 'Kendi sunucunuzda · Ücretsiz',
      hero_title: 'Sınıfınızı tek ekrandan yönetin',
      hero_lead: 'Öğrenci ekranlarını izleyin, dosya paylaşın, duyuru gönderin, sınav kilidi uygulayın. Hepsi okulunuzun kendi ağında, bulut olmadan çalışır.',
      hero_cta_download: 'Programı İndir',
      hero_cta_student: 'Öğrenci Sayfası Oluştur',
      downloads_title: 'İndir',
      downloads_lead: 'Önce öğretmen bilgisayarına ProDesk Teacher kurun. Öğrenci bilgisayarlarına ProDesk Student kurulur.',
      role_teacher: 'ProDesk Teacher',
      role_teacher_pill: 'ÖĞRETMEN',
      teacher_card_desc: 'Öğretmen bilgisayarı. Sunucuyu da kendi içinde çalıştırır.',
      role_student: 'ProDesk Student',
      role_student_pill: 'ÖĞRENCİ',
      student_card_desc: 'Öğrenci bilgisayarı. Kurduktan sonra öğretmenin oluşturduğu bağlantıyla otomatik bağlanır.',
      os_windows: 'Windows',
      os_windows_note: '64-bit kurulum dosyası',
      os_macos_note: 'DMG dosyası',
      os_linux_note: 'AppImage ve .deb (x64)',
      os_android_note: 'Android öğrenci uygulaması',
      os_ios_note: 'iPhone ve iPad',
      btn_download: 'İndir',
      store_play_cta: 'Google Play\'den al',
      store_appstore_cta: 'App Store\'dan al',
      coming_soon: 'Yakında',
      download_note_signing: 'Kurulum dosyaları henüz imzasız. Windows\'ta SmartScreen "Daha fazla bilgi → Yine de çalıştır" diyebilir. macOS\'ta ilk açılışta uygulamaya sağ tıklayıp "Aç" seçin.',
      download_note_limits: 'Windows\'ta tüm özellikler çalışır. macOS ve Linux\'ta temel özellikler çalışır; sınav internet kilidi, cihaz kilitleri, tarayıcı engelleme ve uzaktan kontrol yalnızca Windows\'tadır.',
      download_note_play: 'Google Play ve App Store sürümleri henüz yayınlanmadı; yayınlanınca bu sayfadaki düğmeler etkinleşecek.',
      generator_title: 'Öğrenci Sayfası Oluştur',
      generator_lead: 'Öğretmen bilgisayarınızın IP adresini girin. Öğrencilerinize özel bir sayfa ve bağlantı hazırlayalım. Öğrenci programı kurduktan sonra bu bağlantıya bir kez tıklar; IP adresi otomatik kaydedilir.',
      generator_label: 'Öğretmen bilgisayarının IP adresi',
      generator_ph: '192.168.1.20',
      generator_btn: 'Öğrenci Sayfası Oluştur',
      generator_hint: 'Örnek: 192.168.1.20 — port yazmazsanız 3001 kullanılır. IP adresini ProDesk Teacher penceresinde veya bilgisayarın ağ ayarlarında bulabilirsiniz.',
      generator_error: 'Geçerli bir IP adresi veya sunucu adresi girin. Örnek: 192.168.1.20',
      generator_ready: 'Öğrenci sayfanız hazır',
      generator_link_label: 'Öğrenci sayfası bağlantısı',
      generator_copy: 'Kopyala',
      generator_open: 'Öğrenci Sayfasını Aç',
      generator_direct_label: 'Doğrudan bağlantı (kurulu uygulamayı açar)',
      generator_steps_title: 'Öğrenci ne yapacak?',
      generator_step_1: 'Programı indirip kurar.',
      generator_step_2: 'Öğrenci sayfasındaki "Uygulamayı Aç ve Bağlan" düğmesine basar.',
      generator_step_3: 'Uygulama IP adresini kaydeder ve otomatik bağlanır.',
      generator_qr_caption: 'Öğrenciler telefonla tarayıp öğrenci sayfasını açabilir.',
      help_title: 'Nasıl Çalışır?',
      help_lead: 'Üç adımda sınıfı hazır hale getirin.',
      help_teacher_title: 'Öğretmen için',
      help_t_1_t: 'ProDesk Teacher\'ı kurun',
      help_t_1_d: 'Öğretmen bilgisayarına indirin ve çalıştırın. Sunucu otomatik başlar.',
      help_t_2_t: 'IP adresinizi öğrenin',
      help_t_2_d: 'Windows\'ta "ipconfig", macOS\'ta "ipconfig getifaddr en0", Linux\'ta "hostname -I" komutunu kullanabilirsiniz.',
      help_t_3_t: 'Öğrenci sayfasını oluşturun',
      help_t_3_d: 'IP adresini yukarıdaki alana yazın, bağlantıyı veya QR kodu öğrencilerle paylaşın.',
      help_student_title: 'Öğrenci için',
      help_s_1_t: 'ProDesk Student\'ı kurun',
      help_s_1_d: 'Öğrenci sayfasındaki indirme düğmesini kullanın. Windows, macOS veya Linux sürümünü seçin.',
      help_s_2_t: '"Uygulamayı Aç ve Bağlan"a basın',
      help_s_2_d: 'Öğretmeninizin oluşturduğu sayfadaki büyük düğme ProDesk\'i açar ve sunucu adresini kaydeder.',
      help_s_3_t: 'Hazırsınız',
      help_s_3_d: 'Uygulama otomatik bağlanır. Bir sonraki açılışta IP adresi tekrar sorulmaz.',
      help_note_mac: 'macOS\'ta ekran izleme için ilk açılışta "Ekran Kaydı" izni istenir.',
      help_note_linux: 'Linux\'ta ekran yakalama X11 oturumu ister. Wayland\'da sınırlıdır. ZIP ve Office dönüştürme için "zip" ve LibreOffice kurulu olmalıdır.',
      help_note_name: 'Öğrenci bilgisayarının adı otomatik olarak bilgisayar adından gelir; öğrenci isterse uygulamada değiştirebilir.',
      help_note_network: 'Öğretmen ve öğrenci bilgisayarları aynı ağda olmalı ve 3001 portu güvenlik duvarında açık olmalıdır.',
      footer_note: 'ProDesk — okulunuzun kendi ağında çalışır, verileriniz sizde kalır.',
      footer_github: 'GitHub deposu',
      footer_releases: 'Sürümler',
      footer_privacy: 'Gizlilik Politikası',
      student_missing_title: 'Sunucu adresi bulunamadı',
      student_missing_lead: 'Bu sayfaya öğretmeninizin oluşturduğu bağlantı ile gelmelisiniz. Öğretmeniniz sizin için bir öğrenci sayfası oluşturabilir.',
      student_missing_cta: 'Öğrenci Sayfası Oluştur',
      student_badge: 'Öğrenci Kurulumu',
      student_title: 'Öğretmenine tek tıkla bağlan',
      student_lead: 'ProDesk Student\'ı kurun, sonra aşağıdaki düğmeye basın. Sunucu adresi otomatik kaydedilir; IP adresi yazmanıza gerek kalmaz.',
      student_server_label: 'Öğretmen sunucusu:',
      student_connect: 'Uygulamayı Aç ve Bağlan',
      student_connect_hint: 'Düğme ProDesk Student uygulamasını açar. Tarayıcı "Uygulamayı aç" diye sorarsa izin verin. Uygulama henüz kurulu değilse önce aşağıdan indirin.',
      student_steps_title: 'Adımlar',
      student_step_1_t: 'Programı indirin ve kurun',
      student_step_1_d: 'Aşağıdaki Windows, macOS veya Linux sürümünü indirip kurun.',
      student_step_2_t: 'Bu sayfadaki "Uygulamayı Aç ve Bağlan" düğmesine basın',
      student_step_2_d: 'Öğretmeninizin sunucu adresi uygulamaya otomatik kaydedilir ve bağlantı başlar.',
      student_step_3_t: 'Hazırsınız',
      student_step_3_d: 'Bilgisayar adı otomatik gelir; isterseniz uygulamada değiştirebilirsiniz. Sonraki açılışlarda IP adresi tekrar sorulmaz.',
      student_download_title: 'ProDesk Student indir',
      student_download_lead: 'Kurulumdan sonra bu sayfaya dönüp "Uygulamayı Aç ve Bağlan" düğmesine basın.',
      student_back: '← Ana sayfaya dön',
      toast_copied: 'Bağlantı kopyalandı',
      toast_copy_failed: 'Kopyalanamadı. Bağlantıyı elle seçip kopyalayın.'
    },
    en: {
      site_title_home: 'ProDesk — Classroom Management',
      site_title_student: 'ProDesk Student — Student Setup',
      nav_download: 'Download',
      nav_student_page: 'Student Page',
      nav_help: 'How It Works',
      nav_github: 'GitHub',
      hero_badge: 'Self-hosted · Free',
      hero_title: 'Manage your classroom from one screen',
      hero_lead: 'Watch student screens, share files, send announcements, and lock PCs for exams. Everything runs on your school network, with no cloud.',
      hero_cta_download: 'Download the App',
      hero_cta_student: 'Create a Student Page',
      downloads_title: 'Download',
      downloads_lead: 'First install ProDesk Teacher on the teacher PC. Install ProDesk Student on each student PC.',
      role_teacher: 'ProDesk Teacher',
      role_teacher_pill: 'TEACHER',
      teacher_card_desc: 'Teacher PC. It also runs the server inside the app.',
      role_student: 'ProDesk Student',
      role_student_pill: 'STUDENT',
      student_card_desc: 'Student PC. After install, it connects automatically through the link your teacher creates.',
      os_windows: 'Windows',
      os_windows_note: '64-bit installer',
      os_macos_note: 'DMG file',
      os_linux_note: 'AppImage and .deb (x64)',
      os_android_note: 'Android student app',
      os_ios_note: 'iPhone and iPad',
      btn_download: 'Download',
      store_play_cta: 'Get it on Google Play',
      store_appstore_cta: 'Download on the App Store',
      coming_soon: 'Coming soon',
      download_note_signing: 'The installers are not code-signed yet. On Windows, SmartScreen may say "More info → Run anyway". On macOS, right-click the app and choose "Open" the first time.',
      download_note_limits: 'All features work on Windows. macOS and Linux support the core features; exam internet lock, device locks, browser blocking, and remote control are Windows only.',
      download_note_play: 'The Google Play and App Store versions are not published yet. These buttons will work when they go live.',
      generator_title: 'Create a Student Page',
      generator_lead: 'Enter the IP address of the teacher PC. We will make a page and link for your students. After installing the app, the student clicks the link once; the IP address is saved automatically.',
      generator_label: 'IP address of the teacher PC',
      generator_ph: '192.168.1.20',
      generator_btn: 'Create Student Page',
      generator_hint: 'Example: 192.168.1.20 — if you do not type a port, 3001 is used. You can find the IP in the ProDesk Teacher window or in the network settings.',
      generator_error: 'Enter a valid IP address or server address. Example: 192.168.1.20',
      generator_ready: 'Your student page is ready',
      generator_link_label: 'Student page link',
      generator_copy: 'Copy',
      generator_open: 'Open Student Page',
      generator_direct_label: 'Direct link (opens the installed app)',
      generator_steps_title: 'What does the student do?',
      generator_step_1: 'Download and install the app.',
      generator_step_2: 'Click "Open App and Connect" on the student page.',
      generator_step_3: 'The app saves the IP address and connects automatically.',
      generator_qr_caption: 'Students can scan this with a phone to open the student page.',
      help_title: 'How It Works',
      help_lead: 'Get the classroom ready in three steps.',
      help_teacher_title: 'For the teacher',
      help_t_1_t: 'Install ProDesk Teacher',
      help_t_1_d: 'Download it on the teacher PC and run it. The server starts automatically.',
      help_t_2_t: 'Find your IP address',
      help_t_2_d: 'Use "ipconfig" on Windows, "ipconfig getifaddr en0" on macOS, or "hostname -I" on Linux.',
      help_t_3_t: 'Create the student page',
      help_t_3_d: 'Type the IP address above and share the link or QR code with your students.',
      help_student_title: 'For the student',
      help_s_1_t: 'Install ProDesk Student',
      help_s_1_d: 'Use the download button on the student page. Pick Windows, macOS, or Linux.',
      help_s_2_t: 'Click "Open App and Connect"',
      help_s_2_d: 'The big button on your teacher\'s page opens ProDesk and saves the server address.',
      help_s_3_t: 'You are ready',
      help_s_3_d: 'The app connects automatically. You will not need to type the IP address again.',
      help_note_mac: 'On macOS, the app asks for Screen Recording permission on first launch.',
      help_note_linux: 'On Linux, screen capture needs an X11 session. It is limited on Wayland. Install "zip" and LibreOffice for ZIP export and Office conversion.',
      help_note_name: 'The student PC name comes from the computer hostname; the student can change it in the app.',
      help_note_network: 'Teacher and student PCs must be on the same network, and port 3001 must be open in the firewall.',
      footer_note: 'ProDesk — runs on your school network; your data stays with you.',
      footer_github: 'GitHub repository',
      footer_releases: 'Releases',
      footer_privacy: 'Privacy Policy',
      student_missing_title: 'Server address not found',
      student_missing_lead: 'Open this page through the link your teacher created. Your teacher can create a student page for you.',
      student_missing_cta: 'Create a Student Page',
      student_badge: 'Student Setup',
      student_title: 'Connect to your teacher in one click',
      student_lead: 'Install ProDesk Student, then click the button below. The server address is saved automatically; you do not need to type an IP address.',
      student_server_label: 'Teacher server:',
      student_connect: 'Open App and Connect',
      student_connect_hint: 'The button opens the ProDesk Student app. If the browser asks for permission to open the app, allow it. If the app is not installed yet, download it below first.',
      student_steps_title: 'Steps',
      student_step_1_t: 'Download and install the app',
      student_step_1_d: 'Download and install the Windows, macOS, or Linux version below.',
      student_step_2_t: 'Click "Open App and Connect" on this page',
      student_step_2_d: 'The teacher server address is saved in the app and the connection starts.',
      student_step_3_t: 'You are ready',
      student_step_3_d: 'Your computer name is filled in automatically; you can change it in the app. You will not need the IP address again.',
      student_download_title: 'Download ProDesk Student',
      student_download_lead: 'After installation, come back to this page and click "Open App and Connect".',
      student_back: '← Back to home',
      toast_copied: 'Link copied',
      toast_copy_failed: 'Could not copy. Select the link and copy it manually.'
    }
  };

  var lang = 'tr';
  try {
    lang = localStorage.getItem('ld-site-lang') === 'en' ? 'en' : 'tr';
  } catch (_) { /* storage may be disabled */ }

  function t(key) {
    var table = I18N[lang] || I18N.tr;
    return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key;
  }

  function normalizeServerUrl(raw) {
    if (raw === null || raw === undefined) {
      return null;
    }
    var value = String(raw).trim();
    if (!value) {
      return null;
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      value = 'http://' + value;
    }
    var parsed;
    try {
      parsed = new URL(value);
    } catch (_error) {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || /\s/.test(parsed.hostname)) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.protocol + '//' + parsed.hostname + ':' + (parsed.port || '3001');
  }

  function setupProtocolUrl(serverUrl) {
    return 'prodesk://setup?server=' + encodeURIComponent(serverUrl);
  }

  var toastTimer = null;
  function showToast(message) {
    var toast = document.getElementById('toast');
    if (!toast) {
      return;
    }
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.remove('show');
    }, 2200);
  }

  function applyStores() {
    var stores = { play: PLAY_STORE_URL, appstore: APP_STORE_URL };
    document.querySelectorAll('[data-store]').forEach(function (el) {
      var key = el.getAttribute('data-store');
      var url = stores[key] || '';
      if (url) {
        el.setAttribute('href', url);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener');
        el.classList.remove('disabled');
        el.removeAttribute('aria-disabled');
        el.textContent = t(key === 'play' ? 'store_play_cta' : 'store_appstore_cta');
      } else {
        el.removeAttribute('href');
        el.classList.add('disabled');
        el.setAttribute('aria-disabled', 'true');
        el.textContent = t('coming_soon');
      }
    });
  }

  function applyDownloads() {
    document.querySelectorAll('[data-download]').forEach(function (el) {
      var asset = ASSETS[el.getAttribute('data-download')];
      if (asset) {
        el.setAttribute('href', DOWNLOAD_BASE + asset);
      }
    });
  }

  function applyLanguage() {
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    document.querySelectorAll('[data-i18n-ph]').forEach(function (el) {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph')));
    });
    var titleKey = document.body.getAttribute('data-title-key');
    if (titleKey) {
      document.title = t(titleKey);
    }
    document.querySelectorAll('.lang-switch button').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-lang') === lang);
    });
    applyStores();
  }

  document.querySelectorAll('.lang-switch button').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var next = btn.getAttribute('data-lang');
      if (next !== 'tr' && next !== 'en') {
        return;
      }
      lang = next;
      try { localStorage.setItem('ld-site-lang', lang); } catch (_) { /* ignore */ }
      applyLanguage();
      var error = document.getElementById('ipError');
      if (error && !error.hidden) {
        error.textContent = t('generator_error');
      }
    });
  });

  // Copy buttons (data-copy="#inputId")
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var selector = btn.getAttribute('data-copy');
      var input = document.querySelector(selector);
      if (!input) {
        return;
      }
      var text = input.value || '';
      function fallbackCopy() {
        try {
          input.focus();
          input.select();
          var ok = document.execCommand('copy');
          if (window.getSelection) {
            window.getSelection().removeAllRanges();
          }
          showToast(ok ? t('toast_copied') : t('toast_copy_failed'));
        } catch (_) {
          showToast(t('toast_copy_failed'));
        }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast(t('toast_copied'));
        }).catch(fallbackCopy);
      } else {
        fallbackCopy();
      }
    });
  });

  var page = document.body.getAttribute('data-page');

  if (page === 'index') {
    var form = document.getElementById('studentPageForm');
    var input = document.getElementById('teacherIp');
    var error = document.getElementById('ipError');
    var result = document.getElementById('generatorResult');

    function renderQr(text) {
      var box = document.getElementById('qrCode');
      if (!box) {
        return;
      }
      box.innerHTML = '';
      if (typeof window.qrcode !== 'function') {
        return;
      }
      try {
        var qr = window.qrcode(0, 'M');
        qr.addData(text);
        qr.make();
        box.innerHTML = qr.createSvgTag(6, 2);
        var svg = box.querySelector('svg');
        if (svg) {
          svg.removeAttribute('width');
          svg.removeAttribute('height');
          svg.setAttribute('role', 'img');
        }
      } catch (_) { /* QR is optional */ }
    }

    function generate(raw) {
      if (!form || !input || !error || !result) {
        return;
      }
      var normalized = normalizeServerUrl(raw);
      if (!normalized) {
        error.textContent = t('generator_error');
        error.hidden = false;
        result.hidden = true;
        return;
      }
      error.hidden = true;

      var studentUrl = new URL('student.html', window.location.href);
      studentUrl.searchParams.set('server', normalized);
      var studentUrlText = studentUrl.toString();

      document.getElementById('studentPageUrl').value = studentUrlText;
      document.getElementById('directSetupUrl').value = setupProtocolUrl(normalized);
      document.getElementById('openStudentPage').setAttribute('href', studentUrlText);
      renderQr(studentUrlText);
      result.hidden = false;

      try { localStorage.setItem('ld-teacher-ip', raw.trim()); } catch (_) { /* ignore */ }
    }

    if (form && input) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        generate(input.value);
        if (input.value.trim() && result && !result.hidden) {
          result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });

      var params = new URLSearchParams(window.location.search);
      var fromQuery = params.get('server');
      var stored = '';
      try { stored = localStorage.getItem('ld-teacher-ip') || ''; } catch (_) { stored = ''; }
      var initial = fromQuery || stored;
      if (initial) {
        input.value = initial;
        generate(initial);
      }
    }
  }

  if (page === 'student') {
    var missing = document.getElementById('studentMissing');
    var content = document.getElementById('studentContent');
    var rawServer = new URLSearchParams(window.location.search).get('server');
    var serverUrl = normalizeServerUrl(rawServer);

    if (!serverUrl) {
      if (missing) {
        missing.hidden = false;
      }
      if (content) {
        content.hidden = true;
      }
    } else {
      if (missing) {
        missing.hidden = true;
      }
      if (content) {
        content.hidden = false;
      }
      var label = document.getElementById('studentServerLabel');
      if (label) {
        label.textContent = serverUrl;
      }
      var connect = document.getElementById('connectAppBtn');
      if (connect) {
        connect.setAttribute('href', setupProtocolUrl(serverUrl));
      }
    }
  }

  applyDownloads();
  applyLanguage();
})();
