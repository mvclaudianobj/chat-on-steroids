import type { UiLanguage } from '../shared/ui-language.js';

/** Native recovery dialogs are deliberately independent of the renderer/bridge. */
interface RecoveryCopy {
  title: string; message: string; stopped: string;
  unavailable: string; expired: string; revoked: string; invalid: string;
  wait: string; retry: string; login: string; exit: string;
  resumeTitle: string; resumeMessage: string; resumeDetail: string; resume: string; keepSuspended: string;
}

const copies: Record<UiLanguage, RecoveryCopy> = {
  en: {
    title: 'Chat Marks — authentication interrupted', message: 'Protected connection interrupted',
    stopped: 'Tools, agents, approvals and connections have been stopped. No work will restart without confirmation.',
    unavailable: 'The network or authentication service is temporarily unavailable. Your session was preserved.',
    expired: 'Your seven-day session has expired. Sign in again.',
    revoked: 'The server rejected or revoked your session. Sign in again.',
    invalid: 'Your session information is invalid. Sign in again.',
    wait: 'Wait {0} seconds before reconnecting.', retry: 'Try reconnecting', login: 'Sign in again', exit: 'Exit',
    resumeTitle: 'Chat Marks — resume after disconnection', resumeMessage: 'Resume protected activities?',
    resumeDetail: 'Authentication is confirmed. Restarting may resume previous schedules, agents and connections. Review pending work and explicitly authorize resumption.',
    resume: 'Authorize resumption', keepSuspended: 'Stay suspended and exit'
  },
  'pt-BR': {
    title: 'Chat Marks — autenticação interrompida', message: 'Conexão protegida interrompida',
    stopped: 'As ferramentas, os agentes, as aprovações e as conexões foram parados. Nenhuma atividade será retomada sem confirmação.',
    unavailable: 'O servidor ou a rede está temporariamente indisponível. Sua sessão foi preservada.',
    expired: 'Sua sessão de sete dias terminou. É necessário entrar novamente.',
    revoked: 'O servidor recusou ou revogou sua sessão. É necessário autenticar novamente.',
    invalid: 'Os dados da sessão não são válidos. É necessário autenticar novamente.',
    wait: 'Aguarde {0} segundos antes de reconectar.', retry: 'Tentar reconectar', login: 'Entrar novamente', exit: 'Sair',
    resumeTitle: 'Chat Marks — retomar após desconexão', resumeMessage: 'Retomar atividades protegidas?',
    resumeDetail: 'A autenticação foi confirmada. A reinicialização pode reativar agendamentos, agentes e conexões anteriores. Revise os trabalhos pendentes e autorize expressamente a retomada.',
    resume: 'Autorizar retomada', keepSuspended: 'Manter suspenso e sair'
  },
  'pt-PT': {
    title: 'Chat Marks — autenticação interrompida', message: 'Ligação protegida interrompida',
    stopped: 'As ferramentas, os agentes, as aprovações e as ligações foram interrompidos. Nenhuma atividade será retomada sem confirmação.',
    unavailable: 'O servidor ou a rede está temporariamente indisponível. A sessão foi preservada.',
    expired: 'A sessão de sete dias expirou. Inicie sessão novamente.',
    revoked: 'O servidor recusou ou revogou a sessão. Inicie sessão novamente.',
    invalid: 'Os dados da sessão são inválidos. Inicie sessão novamente.',
    wait: 'Aguarde {0} segundos antes de voltar a ligar.', retry: 'Voltar a ligar', login: 'Iniciar sessão', exit: 'Sair',
    resumeTitle: 'Chat Marks — retomar após desligação', resumeMessage: 'Retomar atividades protegidas?',
    resumeDetail: 'A autenticação foi confirmada. Reiniciar pode reativar tarefas agendadas, agentes e ligações. Reveja o trabalho pendente e autorize a retoma.',
    resume: 'Autorizar retoma', keepSuspended: 'Manter suspenso e sair'
  },
  de: {
    title: 'Chat Marks — Anmeldung unterbrochen', message: 'Geschützte Verbindung unterbrochen',
    stopped: 'Werkzeuge, Agenten, Freigaben und Verbindungen wurden gestoppt. Ohne Bestätigung wird nichts fortgesetzt.',
    unavailable: 'Netzwerk oder Anmeldedienst sind vorübergehend nicht verfügbar. Ihre Sitzung wurde erhalten.',
    expired: 'Ihre siebentägige Sitzung ist abgelaufen. Bitte erneut anmelden.',
    revoked: 'Der Server hat Ihre Sitzung abgelehnt oder widerrufen. Bitte erneut anmelden.',
    invalid: 'Ihre Sitzungsdaten sind ungültig. Bitte erneut anmelden.',
    wait: 'Vor dem erneuten Verbinden {0} Sekunden warten.', retry: 'Erneut verbinden', login: 'Erneut anmelden', exit: 'Beenden',
    resumeTitle: 'Chat Marks — nach Trennung fortsetzen', resumeMessage: 'Geschützte Aktivitäten fortsetzen?',
    resumeDetail: 'Die Anmeldung wurde bestätigt. Beim Neustart können frühere Zeitpläne, Agenten und Verbindungen wieder aktiv werden. Prüfen und bestätigen Sie dies ausdrücklich.',
    resume: 'Fortsetzung erlauben', keepSuspended: 'Gesperrt lassen und beenden'
  },
  es: {
    title: 'Chat Marks — autenticación interrumpida', message: 'Conexión protegida interrumpida',
    stopped: 'Se detuvieron las herramientas, agentes, aprobaciones y conexiones. Nada se reanudará sin confirmación.',
    unavailable: 'La red o el servicio de autenticación no está disponible temporalmente. Se conservó la sesión.',
    expired: 'Tu sesión de siete días ha expirado. Vuelve a iniciar sesión.',
    revoked: 'El servidor rechazó o revocó tu sesión. Vuelve a iniciar sesión.',
    invalid: 'Los datos de sesión no son válidos. Vuelve a iniciar sesión.',
    wait: 'Espera {0} segundos antes de reconectar.', retry: 'Volver a conectar', login: 'Iniciar sesión', exit: 'Salir',
    resumeTitle: 'Chat Marks — reanudar tras desconexión', resumeMessage: '¿Reanudar actividades protegidas?',
    resumeDetail: 'La autenticación está confirmada. Reiniciar puede reactivar tareas programadas, agentes y conexiones anteriores. Revisa los trabajos pendientes y autoriza la reanudación.',
    resume: 'Autorizar reanudación', keepSuspended: 'Mantener suspendido y salir'
  },
  fr: {
    title: 'Chat Marks — authentification interrompue', message: 'Connexion protégée interrompue',
    stopped: 'Les outils, agents, autorisations et connexions ont été arrêtés. Rien ne reprend sans confirmation.',
    unavailable: 'Le réseau ou le service d’authentification est temporairement indisponible. Votre session est conservée.',
    expired: 'Votre session de sept jours a expiré. Connectez-vous à nouveau.',
    revoked: 'Le serveur a refusé ou révoqué votre session. Connectez-vous à nouveau.',
    invalid: 'Les données de session sont invalides. Connectez-vous à nouveau.',
    wait: 'Attendez {0} secondes avant de réessayer.', retry: 'Réessayer', login: 'Se reconnecter', exit: 'Quitter',
    resumeTitle: 'Chat Marks — reprise après déconnexion', resumeMessage: 'Reprendre les activités protégées ?',
    resumeDetail: 'L’authentification est confirmée. Le redémarrage peut réactiver les tâches planifiées, agents et connexions. Vérifiez et autorisez expressément la reprise.',
    resume: 'Autoriser la reprise', keepSuspended: 'Rester suspendu et quitter'
  },
  ru: {
    title: 'Chat Marks — проверка доступа прервана', message: 'Защищённое соединение прервано',
    stopped: 'Инструменты, агенты, подтверждения и подключения остановлены. Без подтверждения работа не возобновится.',
    unavailable: 'Сеть или сервер проверки доступа временно недоступны. Сеанс сохранён.',
    expired: 'Срок семидневного сеанса истёк. Войдите снова.',
    revoked: 'Сервер отклонил или отозвал сеанс. Войдите снова.',
    invalid: 'Недопустимые данные сеанса. Войдите снова.',
    wait: 'Повторите подключение через {0} секунд.', retry: 'Подключиться снова', login: 'Войти снова', exit: 'Выход',
    resumeTitle: 'Chat Marks — продолжение после отключения', resumeMessage: 'Возобновить защищённую работу?',
    resumeDetail: 'Доступ подтверждён. Перезапуск может возобновить задания, работу агентов и подключения. Проверьте незавершённую работу и разрешите продолжение.',
    resume: 'Разрешить продолжение', keepSuspended: 'Оставить остановленным и выйти'
  },
  tr: {
    title: 'Chat Marks — kimlik doğrulama kesildi', message: 'Güvenli bağlantı kesildi',
    stopped: 'Araçlar, aracılar, onaylar ve bağlantılar durduruldu. Onay olmadan hiçbir işlem yeniden başlamaz.',
    unavailable: 'Ağ veya kimlik doğrulama hizmeti geçici olarak kullanılamıyor. Oturumunuz korundu.',
    expired: 'Yedi günlük oturumunuzun süresi doldu. Yeniden giriş yapın.',
    revoked: 'Sunucu oturumunuzu reddetti veya iptal etti. Yeniden giriş yapın.',
    invalid: 'Oturum bilgileriniz geçersiz. Yeniden giriş yapın.',
    wait: 'Yeniden bağlanmadan önce {0} saniye bekleyin.', retry: 'Yeniden bağlan', login: 'Yeniden giriş yap', exit: 'Çıkış',
    resumeTitle: 'Chat Marks — bağlantı sonrası devam', resumeMessage: 'Korumalı işlemler sürdürülsün mü?',
    resumeDetail: 'Kimlik doğrulandı. Yeniden başlatma önceki zamanlanmış işleri, aracıları ve bağlantıları etkinleştirebilir. Bekleyen işleri inceleyip açıkça izin verin.',
    resume: 'Devam etmeye izin ver', keepSuspended: 'Durdur ve çık'
  },
  vi: {
    title: 'Chat Marks — gián đoạn xác thực', message: 'Kết nối bảo vệ bị gián đoạn',
    stopped: 'Công cụ, tác nhân, phê duyệt và kết nối đã dừng. Không tác vụ nào tự chạy lại nếu chưa xác nhận.',
    unavailable: 'Mạng hoặc dịch vụ xác thực tạm thời không khả dụng. Phiên của bạn đã được giữ lại.',
    expired: 'Phiên bảy ngày đã hết hạn. Vui lòng đăng nhập lại.',
    revoked: 'Máy chủ đã từ chối hoặc thu hồi phiên. Vui lòng đăng nhập lại.',
    invalid: 'Thông tin phiên không hợp lệ. Vui lòng đăng nhập lại.',
    wait: 'Chờ {0} giây trước khi kết nối lại.', retry: 'Kết nối lại', login: 'Đăng nhập lại', exit: 'Thoát',
    resumeTitle: 'Chat Marks — tiếp tục sau khi ngắt kết nối', resumeMessage: 'Tiếp tục hoạt động được bảo vệ?',
    resumeDetail: 'Xác thực đã thành công. Khởi động lại có thể kích hoạt tác vụ hẹn giờ, tác nhân và kết nối cũ. Hãy kiểm tra và cho phép rõ ràng.',
    resume: 'Cho phép tiếp tục', keepSuspended: 'Giữ tạm dừng và thoát'
  },
  ja: {
    title: 'Chat Marks — 認証が中断されました', message: '保護された接続が切断されました',
    stopped: 'ツール、エージェント、承認、接続は停止しました。確認なしに作業は再開されません。',
    unavailable: 'ネットワークまたは認証サービスが一時的に利用できません。セッションは保持されています。',
    expired: '7日間のセッションが期限切れです。再度ログインしてください。',
    revoked: 'サーバーがセッションを拒否または取り消しました。再度ログインしてください。',
    invalid: 'セッション情報が無効です。再度ログインしてください。',
    wait: '再接続まで {0} 秒お待ちください。', retry: '再接続する', login: '再度ログイン', exit: '終了',
    resumeTitle: 'Chat Marks — 切断後の再開', resumeMessage: '保護された作業を再開しますか？',
    resumeDetail: '認証が確認されました。再起動すると以前の予定、エージェント、接続が再開する場合があります。保留中の作業を確認して明示的に許可してください。',
    resume: '再開を許可', keepSuspended: '停止したまま終了'
  },
  ko: {
    title: 'Chat Marks — 인증이 중단되었습니다', message: '보호된 연결이 끊어졌습니다',
    stopped: '도구, 에이전트, 승인 및 연결이 중지되었습니다. 확인 없이는 작업이 재개되지 않습니다.',
    unavailable: '네트워크 또는 인증 서비스를 일시적으로 사용할 수 없습니다. 세션은 보존되었습니다.',
    expired: '7일 세션이 만료되었습니다. 다시 로그인하세요.',
    revoked: '서버가 세션을 거부하거나 취소했습니다. 다시 로그인하세요.',
    invalid: '세션 정보가 유효하지 않습니다. 다시 로그인하세요.',
    wait: '재연결 전에 {0}초 기다리세요.', retry: '다시 연결', login: '다시 로그인', exit: '종료',
    resumeTitle: 'Chat Marks — 연결 해제 후 재개', resumeMessage: '보호된 작업을 재개할까요?',
    resumeDetail: '인증이 확인되었습니다. 다시 시작하면 이전 일정, 에이전트 및 연결이 재개될 수 있습니다. 보류 중인 작업을 검토하고 명시적으로 허용하세요.',
    resume: '재개 허용', keepSuspended: '중지 상태로 종료'
  },
  'zh-CN': {
    title: 'Chat Marks — 身份验证中断', message: '受保护连接已中断',
    stopped: '工具、代理、审批和连接已停止。未经确认，不会恢复任何任务。',
    unavailable: '网络或身份验证服务暂时不可用。会话已保留。',
    expired: '七天会话已过期，请重新登录。',
    revoked: '服务器已拒绝或撤销会话，请重新登录。',
    invalid: '会话信息无效，请重新登录。',
    wait: '请等待 {0} 秒后重新连接。', retry: '重新连接', login: '重新登录', exit: '退出',
    resumeTitle: 'Chat Marks — 断线后恢复', resumeMessage: '恢复受保护的活动？',
    resumeDetail: '身份已验证。重启可能恢复之前的计划任务、代理和连接。请检查待办工作并明确授权恢复。',
    resume: '授权恢复', keepSuspended: '保持暂停并退出'
  },
  'zh-TW': {
    title: 'Chat Marks — 身分驗證中斷', message: '受保護連線已中斷',
    stopped: '工具、代理程式、核准與連線已停止。未經確認，不會恢復任何工作。',
    unavailable: '網路或驗證服務暫時無法使用。工作階段已保留。',
    expired: '七天工作階段已過期，請重新登入。',
    revoked: '伺服器已拒絕或撤銷工作階段，請重新登入。',
    invalid: '工作階段資訊無效，請重新登入。',
    wait: '請等待 {0} 秒後重新連線。', retry: '重新連線', login: '重新登入', exit: '結束',
    resumeTitle: 'Chat Marks — 中斷後恢復', resumeMessage: '恢復受保護的活動？',
    resumeDetail: '身分已驗證。重新啟動可能恢復先前的排程、代理程式及連線。請檢查待處理工作並明確授權恢復。',
    resume: '授權恢復', keepSuspended: '保持暫停並結束'
  }
};

export function markspanelRecoveryCopy(language: UiLanguage | undefined): Readonly<RecoveryCopy> {
  return language ? copies[language] : copies.en;
}
