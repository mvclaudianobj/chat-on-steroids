/** Native startup dialog text is available before the renderer's locale catalog loads. */
export interface MigrationCopy {
  title: string;
  question: string;
  keep: string;
  import: string;
  conflict: string;
  empty: string;
  credentials: string;
  recovery: string;
  interrupted: string;
  closeOther: string;
  failed: string;
  failedDetail: string;
  close: string;
}
const en: MigrationCopy = {
  title: 'Chat Marks data migration',
  question: 'Import your old Chat On Steroids data into Chat Marks?',
  keep: 'Keep current profile',
  import: 'Import and preserve both profiles',
  conflict: 'Chat Marks already contains another profile and possibly a different vault. Import archives the ENTIRE current profile separately before copying the old one. Both original profiles remain preserved. Cancel to keep the current Chat Marks data.',
  empty: 'Copy chats, Company, bindings, Skills, plugins, pets, settings and the encrypted vault into Chat Marks. The original profile remains untouched.',
  credentials: 'Legacy encrypted credentials are preserved separately. You will need to sign in and reconnect services.',
  recovery: 'Recover the vault ONLY in the NEW Chat Marks profile, with the master password in Settings > Chat Marks Vault > Recover. Never type it in a chat.',
  interrupted: 'A previous migration was interrupted. Its files will be checked before it resumes.',
  closeOther: 'Continue only after closing other installations using these profiles.',
  failed: 'Data migration could not finish safely',
  failedDetail: 'Both original profiles and any safety copies were preserved. Chat Marks will close. Review the migration before trying again.',
  close: 'Close Chat Marks'
};
const translations: Record<string, MigrationCopy> = {
  'pt-BR': {
    title: 'Migração de dados do Chat Marks', question: 'Importar seus dados antigos do Chat On Steroids para o Chat Marks?',
    keep: 'Manter perfil atual', import: 'Importar e preservar os dois perfis',
    conflict: 'O Chat Marks já tem outro perfil e pode conter um cofre diferente. A importação arquiva o perfil atual INTEIRO em uma pasta de segurança antes de copiar o antigo. Os dois originais são preservados. Cancele para manter os dados atuais.',
    empty: 'Copiar conversas, Empresa, vínculos, Skills, plugins, pets, configurações e cofre criptografado para o Chat Marks. O perfil original permanece intacto.',
    credentials: 'As credenciais criptografadas antigas serão preservadas separadamente. Será necessário entrar novamente e reconectar os serviços.',
    recovery: 'Recupere o cofre SOMENTE no NOVO perfil Chat Marks, informando a senha mestra em Configurações > Chat Marks Vault > Recover. Nunca digite a senha no chat.',
    interrupted: 'Foi detectada uma migração interrompida. Os arquivos serão verificados antes da retomada.',
    closeOther: 'Continue somente após fechar outras instalações que estejam usando esses perfis.',
    failed: 'A migração não pôde ser concluída com segurança',
    failedDetail: 'Os perfis originais e as cópias de segurança foram preservados. O Chat Marks será fechado. Revise a migração antes de tentar novamente.',
    close: 'Fechar Chat Marks'
  },
  'pt-PT': {
    title: 'Migração de dados do Chat Marks', question: 'Importar os seus dados antigos do Chat On Steroids para o Chat Marks?',
    keep: 'Manter perfil atual', import: 'Importar e preservar os dois perfis',
    conflict: 'O Chat Marks já contém outro perfil e possivelmente um cofre diferente. A importação arquiva o perfil atual COMPLETO numa pasta de segurança antes de copiar o antigo. Os dois originais são preservados. Cancele para manter os dados atuais.',
    empty: 'Copiar conversas, Empresa, vínculos, Skills, plugins, pets, definições e o cofre cifrado para o Chat Marks. O perfil original mantém-se intacto.',
    credentials: 'As credenciais cifradas antigas são guardadas separadamente. Terá de iniciar sessão e voltar a ligar os serviços.',
    recovery: 'Recupere o cofre APENAS no NOVO perfil Chat Marks, com a palavra-passe mestra em Definições > Chat Marks Vault > Recover. Nunca a escreva no chat.',
    interrupted: 'Foi detetada uma migração interrompida. Os ficheiros serão verificados antes da retoma.',
    closeOther: 'Continue apenas depois de fechar outras instalações que utilizem estes perfis.',
    failed: 'Não foi possível concluir a migração em segurança',
    failedDetail: 'Os perfis originais e as cópias de segurança foram preservados. O Chat Marks irá fechar. Reveja a migração antes de tentar novamente.',
    close: 'Fechar Chat Marks'
  },
  es: {
    title: 'Migración de datos de Chat Marks', question: '¿Importar tus datos antiguos de Chat On Steroids a Chat Marks?',
    keep: 'Conservar perfil actual', import: 'Importar y conservar ambos perfiles',
    conflict: 'Chat Marks ya contiene otro perfil, posiblemente con una bóveda diferente. La importación guarda el perfil actual COMPLETO en una carpeta de seguridad antes de copiar el anterior. Ambos originales se conservan. Cancela para mantener los datos actuales.',
    empty: 'Copiar chats, Empresa, vínculos, Skills, plugins, mascotas, ajustes y bóveda cifrada a Chat Marks. El perfil original permanece intacto.',
    credentials: 'Las credenciales cifradas antiguas se guardarán por separado. Tendrás que iniciar sesión y reconectar los servicios.',
    recovery: 'Recupera la bóveda SOLO en el perfil NUEVO de Chat Marks, introduciendo la contraseña maestra en Configuración > Chat Marks Vault > Recover. Nunca la escribas en un chat.',
    interrupted: 'Se encontró una migración interrumpida. Los archivos se verificarán antes de reanudarla.',
    closeOther: 'Continúa solo después de cerrar otras instalaciones que utilicen estos perfiles.',
    failed: 'No se pudo completar la migración de forma segura',
    failedDetail: 'Los perfiles originales y las copias de seguridad se conservaron. Chat Marks se cerrará. Revisa la migración antes de reintentar.',
    close: 'Cerrar Chat Marks'
  },
  fr: {
    title: 'Migration des données Chat Marks', question: 'Importer vos anciennes données Chat On Steroids dans Chat Marks ?',
    keep: 'Conserver le profil actuel', import: 'Importer en conservant les deux profils',
    conflict: 'Chat Marks contient déjà un autre profil, peut-être avec un coffre différent. L’importation archive le profil actuel ENTIER dans un dossier de sauvegarde avant de copier l’ancien. Les deux originaux sont conservés. Annulez pour garder les données actuelles.',
    empty: 'Copier les chats, l’Entreprise, les liens, les Skills, les plugins, les animaux, les paramètres et le coffre chiffré vers Chat Marks. Le profil original reste intact.',
    credentials: 'Les anciens identifiants chiffrés sont sauvegardés séparément. Vous devrez vous reconnecter aux services.',
    recovery: 'Récupérez le coffre UNIQUEMENT dans le NOUVEAU profil Chat Marks avec le mot de passe maître dans Paramètres > Chat Marks Vault > Recover. Ne le saisissez jamais dans un chat.',
    interrupted: 'Une migration interrompue a été détectée. Ses fichiers seront vérifiés avant la reprise.',
    closeOther: 'Fermez les autres installations utilisant ces profils avant de continuer.',
    failed: 'La migration n’a pas pu être terminée en toute sécurité',
    failedDetail: 'Les profils originaux et toutes les sauvegardes ont été conservés. Chat Marks va se fermer. Vérifiez la migration avant de réessayer.',
    close: 'Fermer Chat Marks'
  },
  de: {
    title: 'Chat Marks Datenmigration', question: 'Alte Daten von Chat On Steroids nach Chat Marks importieren?',
    keep: 'Aktuelles Profil behalten', import: 'Importieren und beide Profile sichern',
    conflict: 'Chat Marks enthält bereits ein anderes Profil, möglicherweise mit einem anderen Tresor. Vor dem Import wird das GESAMTE aktuelle Profil gesichert. Beide Originale bleiben erhalten. Abbrechen behält die aktuellen Daten.',
    empty: 'Chats, Unternehmen, Verknüpfungen, Skills, Plugins, Haustiere, Einstellungen und den verschlüsselten Tresor nach Chat Marks kopieren. Das ursprüngliche Profil bleibt erhalten.',
    credentials: 'Alte verschlüsselte Zugangsdaten werden separat aufbewahrt. Eine erneute Anmeldung und Verbindung der Dienste ist erforderlich.',
    recovery: 'Den Tresor NUR im NEUEN Chat Marks Profil mit dem Masterpasswort unter Einstellungen > Chat Marks Vault > Recover wiederherstellen. Niemals im Chat eingeben.',
    interrupted: 'Eine unterbrochene Migration wurde erkannt. Die Dateien werden vor der Fortsetzung geprüft.',
    closeOther: 'Vor dem Fortfahren andere Installationen schließen, die diese Profile verwenden.',
    failed: 'Die Migration konnte nicht sicher abgeschlossen werden',
    failedDetail: 'Beide ursprünglichen Profile und alle Sicherungen wurden bewahrt. Chat Marks wird geschlossen. Die Migration vor einem neuen Versuch prüfen.',
    close: 'Chat Marks schließen'
  },
  ja: {
    title: 'Chat Marks データ移行', question: '旧 Chat On Steroids のデータを Chat Marks に取り込みますか？',
    keep: '現在のプロフィールを保持', import: '両方を保存して取り込む',
    conflict: 'Chat Marks には別のプロフィールや金庫が存在します。取り込む前に現在のプロフィール全体を別の安全なフォルダーに保存します。両方の元データを保持します。キャンセルすると現在のデータを使います。',
    empty: 'チャット、会社、紐付け、Skills、プラグイン、ペット、設定、暗号化金庫をコピーします。元データは変更しません。',
    credentials: '旧暗号化認証情報は別に保存されます。サービスへの再ログインが必要です。',
    recovery: '金庫の復旧は新しい Chat Marks プロフィールのみで行い、設定 > Chat Marks Vault > Recover にマスターパスワードを入力してください。チャットには入力しないでください。',
    interrupted: '中断された移行が見つかりました。再開前にファイルを検証します。',
    closeOther: '続行する前に、これらのプロフィールを使う他のアプリを閉じてください。',
    failed: '安全にデータ移行を完了できませんでした',
    failedDetail: '元のプロフィールとバックアップは保存されています。Chat Marks を終了します。再試行前に移行を確認してください。',
    close: 'Chat Marks を終了'
  },
  ko: {
    title: 'Chat Marks 데이터 이전', question: '이전 Chat On Steroids 데이터를 Chat Marks로 가져오시겠습니까?',
    keep: '현재 프로필 유지', import: '두 프로필을 보존하고 가져오기',
    conflict: 'Chat Marks에 다른 프로필과 금고가 이미 있을 수 있습니다. 가져오기 전에 현재 프로필 전체를 별도 백업 폴더에 보관합니다. 두 원본은 모두 보존됩니다. 취소하면 현재 데이터를 유지합니다.',
    empty: '채팅, 회사, 연결, Skills, 플러그인, 펫, 설정 및 암호화 금고를 복사합니다. 원본은 변경하지 않습니다.',
    credentials: '이전 암호화 자격 증명은 별도로 보관합니다. 서비스에 다시 로그인해야 합니다.',
    recovery: '금고는 새 Chat Marks 프로필에서만 설정 > Chat Marks Vault > Recover에 마스터 암호를 입력해 복구하세요. 채팅에 입력하지 마세요.',
    interrupted: '중단된 이전 작업이 발견되었습니다. 재개 전에 파일을 검증합니다.',
    closeOther: '계속하기 전에 이 프로필을 사용하는 다른 설치를 종료하세요.',
    failed: '데이터 이전을 안전하게 완료하지 못했습니다',
    failedDetail: '원본 프로필과 백업은 보존되었습니다. Chat Marks가 종료됩니다. 재시도 전에 이전 상태를 확인하세요.',
    close: 'Chat Marks 종료'
  },
  ru: {
    title: 'Перенос данных Chat Marks', question: 'Импортировать старые данные Chat On Steroids в Chat Marks?',
    keep: 'Оставить текущий профиль', import: 'Импортировать, сохранив оба профиля',
    conflict: 'В Chat Marks уже есть другой профиль, возможно с другим хранилищем. Перед импортом ВЕСЬ текущий профиль будет сохранён отдельно. Оба оригинала останутся нетронутыми. Отмена сохранит текущие данные.',
    empty: 'Скопировать чаты, Компанию, привязки, Skills, плагины, питомцев, настройки и зашифрованное хранилище. Исходный профиль не меняется.',
    credentials: 'Старые зашифрованные учётные данные сохраняются отдельно. Потребуется повторный вход в сервисы.',
    recovery: 'Восстанавливайте хранилище ТОЛЬКО в НОВОМ профиле Chat Marks, вводя мастер-пароль в Настройки > Chat Marks Vault > Recover. Никогда не вводите его в чат.',
    interrupted: 'Обнаружен прерванный перенос. Перед продолжением файлы будут проверены.',
    closeOther: 'Продолжайте только после закрытия других установок, использующих эти профили.',
    failed: 'Не удалось безопасно завершить перенос данных',
    failedDetail: 'Оба исходных профиля и резервные копии сохранены. Chat Marks закроется. Проверьте перенос перед повторной попыткой.',
    close: 'Закрыть Chat Marks'
  },
  tr: {
    title: 'Chat Marks veri taşıma', question: 'Eski Chat On Steroids verileri Chat Marks’a aktarılsın mı?',
    keep: 'Geçerli profili koru', import: 'İki profili koruyarak aktar',
    conflict: 'Chat Marks içinde farklı bir kasa bulunan başka bir profil zaten olabilir. Aktarmadan önce mevcut profil TAMAMEN ayrı bir güvenlik klasörüne alınır. İki orijinal de korunur. İptal mevcut verileri tutar.',
    empty: 'Sohbetleri, Şirketi, bağlantıları, Skills, eklentileri, evcil hayvanları, ayarları ve şifreli kasayı kopyalar. Eski profil korunur.',
    credentials: 'Eski şifreli kimlik bilgileri ayrı korunur. Hizmetlere yeniden giriş yapmanız gerekir.',
    recovery: 'Kasayı YALNIZCA YENİ Chat Marks profilinde Ayarlar > Chat Marks Vault > Recover altında ana parolanızla kurtarın. Parolayı sohbete yazmayın.',
    interrupted: 'Yarım kalmış bir taşıma bulundu. Devam etmeden önce dosyalar doğrulanacak.',
    closeOther: 'Bu profilleri kullanan diğer uygulamaları kapattıktan sonra devam edin.',
    failed: 'Veri taşıma güvenli biçimde tamamlanamadı',
    failedDetail: 'Orijinal profiller ve yedekler korundu. Chat Marks kapanacak. Yeniden denemeden önce taşımayı inceleyin.',
    close: 'Chat Marks’ı kapat'
  },
  vi: {
    title: 'Di chuyển dữ liệu Chat Marks', question: 'Nhập dữ liệu Chat On Steroids cũ vào Chat Marks?',
    keep: 'Giữ hồ sơ hiện tại', import: 'Nhập và giữ cả hai hồ sơ',
    conflict: 'Chat Marks đã có hồ sơ khác, có thể có kho bí mật riêng. Toàn bộ hồ sơ hiện tại sẽ được sao lưu vào thư mục riêng trước khi nhập. Cả hai bản gốc được giữ nguyên. Hủy để dùng dữ liệu hiện tại.',
    empty: 'Sao chép cuộc trò chuyện, Công ty, liên kết, Skills, plugin, thú cưng, cài đặt và kho bí mật mã hóa. Hồ sơ gốc không thay đổi.',
    credentials: 'Thông tin đăng nhập mã hóa cũ được giữ riêng. Bạn cần đăng nhập và kết nối dịch vụ lại.',
    recovery: 'Chỉ khôi phục kho bí mật trong hồ sơ Chat Marks MỚI bằng mật khẩu chính tại Cài đặt > Chat Marks Vault > Recover. Không nhập mật khẩu vào trò chuyện.',
    interrupted: 'Phát hiện di chuyển bị gián đoạn. Tệp sẽ được kiểm tra trước khi tiếp tục.',
    closeOther: 'Chỉ tiếp tục sau khi đóng các ứng dụng khác dùng những hồ sơ này.',
    failed: 'Không thể di chuyển dữ liệu an toàn',
    failedDetail: 'Hồ sơ gốc và bản sao lưu vẫn được giữ. Chat Marks sẽ đóng. Hãy kiểm tra trước khi thử lại.',
    close: 'Đóng Chat Marks'
  },
  'zh-CN': {
    title: 'Chat Marks 数据迁移', question: '将旧 Chat On Steroids 数据导入 Chat Marks？',
    keep: '保留当前配置', import: '导入并保留两个配置',
    conflict: 'Chat Marks 已有另一个配置及可能不同的保险库。导入前会将当前配置的全部内容存入独立安全目录。两个原始配置均会保留。取消可继续使用当前数据。',
    empty: '复制聊天、公司、关联、Skills、插件、宠物、设置和加密保险库。原始配置保持不变。',
    credentials: '旧加密凭据将另行保留。您需要重新登录并连接服务。',
    recovery: '仅在新的 Chat Marks 配置中通过 设置 > Chat Marks Vault > Recover 输入主密码恢复保险库。切勿在聊天中输入密码。',
    interrupted: '检测到中断的迁移。继续前将验证文件。',
    closeOther: '请先关闭正在使用这些配置的其他程序。',
    failed: '无法安全完成数据迁移',
    failedDetail: '原始配置及安全副本均已保留。Chat Marks 将关闭。请检查迁移后再重试。',
    close: '关闭 Chat Marks'
  },
  'zh-TW': {
    title: 'Chat Marks 資料移轉', question: '將舊 Chat On Steroids 資料匯入 Chat Marks？',
    keep: '保留目前設定檔', import: '匯入並保留兩個設定檔',
    conflict: 'Chat Marks 已有另一個設定檔，可能包含不同的保險庫。匯入前會先將目前設定檔全部存入獨立的安全目錄。兩份原始資料都會保留。取消即可繼續使用目前資料。',
    empty: '複製聊天、公司、連結、Skills、外掛、寵物、設定及加密保險庫。原始設定檔不會變更。',
    credentials: '舊加密憑證將另外保存。您必須重新登入並連接服務。',
    recovery: '僅在新的 Chat Marks 設定檔，於 設定 > Chat Marks Vault > Recover 輸入主密碼以復原保險庫。切勿在聊天中輸入密碼。',
    interrupted: '偵測到中斷的移轉。繼續之前會先驗證檔案。',
    closeOther: '請先關閉正在使用這些設定檔的其他程式。',
    failed: '無法安全完成資料移轉',
    failedDetail: '原始設定檔及安全副本皆已保留。Chat Marks 將關閉。請檢查後再重試。',
    close: '關閉 Chat Marks'
  }
};

export function migrationCopy(locale: string): MigrationCopy {
  const normalized = locale.replace('_', '-');
  if (/^zh-(?:hant|tw|hk|mo)/i.test(normalized)) return translations['zh-TW']!;
  if (/^zh(?:-|$)/i.test(normalized)) return translations['zh-CN']!;
  if (normalized.toLowerCase() === 'pt') return translations['pt-BR']!;
  if (/^pt-/i.test(normalized)) return translations[normalized.toLowerCase() === 'pt-br' ? 'pt-BR' : 'pt-PT']!;
  return translations[normalized] ?? translations[normalized.split('-')[0]!] ?? en;
}
export const MIGRATION_LOCALES = Object.freeze(Object.keys(translations));
