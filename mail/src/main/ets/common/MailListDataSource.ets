import { MailItem } from './MailModels'

export class MailListDataSource implements IDataSource {
  private dataList: MailItem[] = []
  private listeners: DataChangeListener[] = []

  totalCount(): number {
    return this.dataList.length
  }

  getData(index: number): MailItem {
    return this.dataList[index]
  }

  registerDataChangeListener(listener: DataChangeListener): void {
    const exists = this.listeners.findIndex((l: DataChangeListener): boolean => l === listener)
    if (exists < 0) {
      this.listeners.push(listener)
    }
  }

  unregisterDataChangeListener(listener: DataChangeListener): void {
    const pos = this.listeners.findIndex((l: DataChangeListener): boolean => l === listener)
    if (pos >= 0) {
      this.listeners.splice(pos, 1)
    }
  }

  setData(data: MailItem[]): void {
    if (this.dataList.length === 0 || data.length === 0) {
      this.dataList = data.slice()
      this.notifyDataReload()
      return
    }
    const retained: Set<number> = new Set<number>()
    data.forEach((item: MailItem) => { retained.add(item.id) })
    for (let index = this.dataList.length - 1; index >= 0; index--) {
      if (!retained.has(this.dataList[index].id)) {
        this.dataList.splice(index, 1)
        this.notifyDataDelete(index)
      }
    }
    for (let index = 0; index < data.length; index++) {
      const item: MailItem = data[index]
      if (index < this.dataList.length && this.dataList[index].id === item.id) {
        if (this.dataList[index] !== item) {
          this.dataList[index] = item
          this.notifyDataChange(index)
        }
      } else {
        const previous: number = this.dataList.findIndex((current: MailItem) => current.id === item.id)
        if (previous >= 0) { this.dataList.splice(previous, 1); this.notifyDataDelete(previous) }
        this.dataList.splice(index, 0, item)
        this.notifyDataAdd(index)
      }
    }
  }

  appendData(data: MailItem[]): void {
    for (let index = 0; index < data.length; index++) {
      this.dataList.push(data[index])
      this.notifyDataAdd(this.dataList.length - 1)
    }
  }

  updateItem(id: number, updatedItem: MailItem): void {
    for (let i = 0; i < this.dataList.length; i++) {
      if (this.dataList[i].id === id) {
        this.dataList[i] = updatedItem
        this.notifyDataChange(i)
        return
      }
    }
  }

  removeItem(id: number): void {
    for (let i = 0; i < this.dataList.length; i++) {
      if (this.dataList[i].id === id) {
        this.dataList.splice(i, 1)
        this.notifyDataDelete(i)
        return
      }
    }
  }

  private notifyDataReload(): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataReloaded()
    }
  }

  private notifyDataChange(index: number): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataChange(index)
    }
  }

  private notifyDataAdd(index: number): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataAdd(index)
    }
  }

  private notifyDataDelete(index: number): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataDelete(index)
    }
  }
}
