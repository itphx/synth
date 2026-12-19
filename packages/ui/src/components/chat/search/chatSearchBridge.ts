// Мост активного чата для плавающей панели поиска.
//
// Один активный чат (CenterPanel рендерит только активную вкладку): `ChatTab`
// регистрирует мост при монтировании и снимает на unmount. Панель поиска
// работает поверх любой вкладки и через мост прокручивает ленту к сообщению
// и догружает старые страницы, если цели ещё нет в загруженной ленте.

export interface ChatSearchBridge {
  sessionId: string
  /** Прокрутить к сообщению в загруженной ленте; `false` — цели нет. */
  scrollToMessage(messageId: string): boolean
  /** Догрузить следующую (более старую) страницу истории. */
  loadOlder(): Promise<void>
  /** Есть ли ещё не загруженные старые сообщения. */
  hasOlder(): boolean
}

let activeBridge: ChatSearchBridge | null = null

export function registerChatSearchBridge(b: ChatSearchBridge | null): void {
  activeBridge = b
}

export function getChatSearchBridge(): ChatSearchBridge | null {
  return activeBridge
}
