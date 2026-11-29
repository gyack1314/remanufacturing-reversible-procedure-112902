# 再制造拆解规程的可逆性与实物接管

实物用序号区分。opening 代表打开后可达区域。clip 取下即耗尽，bolt 可原样退回。taken 表示另一工位已实际领取，不是计划。操作只在本地模拟。 控制用例之间重置。深工位库存中有新 clip 序号 p9；module 不得用备件 m6 替代。

资料目录 inputs 包含 procedure.json、episodes.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
