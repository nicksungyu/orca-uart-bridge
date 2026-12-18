# UART Bridge

[Orca](https://github.com/stablyai/orca) 外掛。**只支援 Windows。**

[English](README.md)

UART Bridge 把這台 Windows 電腦的 COM port 分享給遠端 Linux 工作站。每個分享的 port 在這台電腦的
Orca 終端裡有一個串口 console，並在你勾選的每台工作站上出現為虛擬串口 `~/dev/ttyUART<N>`
（`<N>` 是 COM 編號），任何串口工具都能開啟。

## 需求

- Windows，`PATH` 上有 Python 3 和 OpenSSH client（`ssh`）。
- 這台電腦要有 [pyserial](https://pypi.org/project/pyserial/)，面板會提供安裝按鈕。
- Orca 1.4.274 以上。
- 工作站要先在 Orca 加成 SSH 主機，能用 SSH 金鑰登入（`BatchMode=yes`，不會詢問密碼），並裝有
  `python3`。工作站沒有 pyserial 時會替你的帳號安裝。

## 安裝

```sh
orca plugin install nicksungyu/orca-uart-bridge
```

Orca 會列出外掛能做的事，請你核准。

## 功能

- 同時分享多個 COM port，各自設定速度和工作站。
- Orca 終端裡的串口 console：在這台電腦直接輸入、看裝置輸出，工作站使用中也可以。
- 每台工作站上的虛擬串口，例如 `picocom -b 921600 ~/dev/ttyUART45`。
- Console 選項：HEX 顯示、Backspace 送 BS 或 DEL、自動調整大小（終端尺寸改變時送
  `stty rows/cols`）、console 記錄（存在 `%USERPROFILE%\.orca-uart\logs`）。
- 面板：每個 port 的狀態和路徑（這台電腦的 console，再到每台工作站和它的虛擬串口），
  啟動 / 停止、開啟 console、新增 / 編輯 / 刪除、單獨重試某台工作站。
- 狀態列 **UART**：綠 = 分享中，黃 = 有工作站沒連上，紅 = 因錯誤停止。滑過看每個 port，
  點一下開啟面板。
- Port 停止或工作站連不上時通知你。
- 命令面板：**UART Bridge: Open panel**。
- 設定（Settings → Plugins → UART Bridge）：語言（跟隨 Orca、English 或繁體中文）、Python 路徑、
  Console 工作區（console 終端要開在哪個 Orca 工作區，填側邊欄顯示的名稱或資料夾路徑；留空則用啟動 port 時你正在看的工作區）。

## 運作方式

啟動 port 時會開一個 Orca 終端執行 `python/uart_server.py`：開啟 COM port、顯示 console，並只在
`127.0.0.1` 以 RFC 2217 提供這個 port。

接著 worker（`src/worker.ts`）對每台工作站：

1. 透過 `ssh host python3 -` 執行設定腳本：把 `uart_client.py` 複製到 `~/.orca-uart/`、建立只有你的
   帳號能開的 socket 資料夾、清掉舊 socket，沒有 pyserial 就安裝。
2. 啟動 `ssh -tt -R <socket>:127.0.0.1:<port> host python3 ~/.orca-uart/uart_client.py ...`。client
   把通道轉成 pseudo terminal，並連結到 `~/dev/ttyUART<N>`。

停止 port 或關掉它的終端，會結束 ssh 連線並移除連結。

設定存在 `%USERPROFILE%\.orca-uart\config.json`，放在外掛資料夾外，存檔不會讓外掛重新載入。
執行中的 port 記在旁邊的 `state.json`，worker 重新載入後會接回來。

## 開發

```sh
orca plugin validate .
orca plugin test .            # src/*.test.ts(x)
orca plugin check .           # 依 src/panel.check.ts 每個情境畫一次面板
orca plugin dev load . --approve <fingerprint>
orca plugin logs local.uart-bridge
orca plugin dev request . uart.snapshot
```

## 授權

[MIT](LICENSE)
