/**
 * Короткая подсветка сообщения после перехода к нему: выбор элемента
 * (пузырь → блок хода → контейнер), повторный запуск анимации, тишина при
 * отсутствии цели.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { flashAnswer, flashMessage, MESSAGE_FLASH_CLASS } from './messageFlash'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('flashMessage', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('вешает класс на пузырь сообщения', async () => {
    document.body.innerHTML = '<div data-message-id="m1"><div data-bubble=""></div></div>'
    flashMessage(document.body, 'm1')
    await wait(60)
    expect(document.body.querySelector('[data-bubble]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })

  it('сегмент внутри блока хода — подсвечивается блок', async () => {
    document.body.innerHTML = '<div data-testid="turn-block"><div data-message-id="m2"></div></div>'
    flashMessage(document.body, 'm2')
    await wait(60)
    expect(document.body.querySelector('[data-testid="turn-block"]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })

  it('нет элемента — тихо, без исключений', async () => {
    document.body.innerHTML = '<div></div>'
    flashMessage(document.body, 'nope')
    await wait(60)
    expect(document.body.querySelector(`.${MESSAGE_FLASH_CLASS}`)).toBeNull()
  })
})

describe('flashAnswer', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  const multiStep = () =>
    '<div data-testid="turn-block">'
    + '<div data-step-divider><div></div></div>'
    + '<div data-message-id="m2"><div data-bubble=""></div></div>'
    + '</div>'

  it('подробный вид: подсвечивается граница пузыря (блок хода)', async () => {
    document.body.innerHTML = multiStep()
    flashAnswer(document.body, 'm2', 'detailed')
    await wait(60)
    expect(document.body.querySelector('[data-testid="turn-block"]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
    expect(document.body.querySelector('[data-step-divider]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(false)
  })

  it('«Лента»: подсвечивается разделитель над последним шагом', async () => {
    document.body.innerHTML = multiStep()
    flashAnswer(document.body, 'm2', 'feed')
    await wait(60)
    expect(document.body.querySelector('[data-step-divider]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
    expect(document.body.querySelector('[data-testid="turn-block"]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(false)
  })

  it('«Лента»: разделитель попытки между шагом и разделителем не мешает', async () => {
    document.body.innerHTML =
      '<div data-testid="turn-block">'
      + '<div data-step-divider></div>'
      + '<div data-attempt-divider></div>'
      + '<div data-message-id="m5"></div>'
      + '</div>'
    flashAnswer(document.body, 'm5', 'feed')
    await wait(60)
    expect(document.body.querySelector('[data-step-divider]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })

  it('одиночный ответ: в подробном виде — его пузырь, в «Ленте» без разделителя — шаг', async () => {
    document.body.innerHTML = '<div data-message-id="m3"><div data-bubble=""></div></div>'
    flashAnswer(document.body, 'm3', 'detailed')
    await wait(60)
    expect(document.body.querySelector('[data-bubble]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)

    document.body.innerHTML = '<div data-message-id="m4"><div data-bubble=""></div></div>'
    flashAnswer(document.body, 'm4', 'feed')
    await wait(60)
    expect(document.body.querySelector('[data-bubble]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })
})
