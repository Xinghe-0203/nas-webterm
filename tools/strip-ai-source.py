#!/usr/bin/env python3
"""把普通版目录里的源码剥离成「完全不含 AI 代码」的样子。

做的事：
  1. Rust：删除所有 `// AI-ONLY-BEGIN … // AI-ONLY-END` 区块（AI 相关的模块声明、
     字段、参数解析、方法都放在这些区块里）；再清掉残余的 `#[cfg(feature = "ai")]`
     标注；最后断言源码里不再出现 `cfg(feature = "ai")`。
  2. 前端：web/src/ai/ 整个目录删除，app.ts / bridge 改用空实现。

普通版目录因此是**自洽可编译**的：不是「编译时跳过 AI」，而是「源码里就没有 AI」。

用法：python3 tools/strip-ai-source.py <普通版目录>
"""

import os
import re
import shutil
import sys


def die(msg: str) -> None:
    print(f"strip-ai-source: {msg}", file=sys.stderr)
    sys.exit(1)


def read(path: str) -> str:
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def write(path: str, text: str) -> None:
    # newline="\n" 强制 LF：Git Bash / Windows 下的默认换行是 CRLF，
    # 写回去会让普通版脚本带 \r（在 NAS 上直接报 command not found）。
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


# 成对区块：AI-ONLY-BEGIN 与 AI-ONLY-END 之间整段删除（含两端的注释行）。
AI_ONLY_BLOCK = re.compile(
    r"[ \t]*// AI-ONLY-BEGIN[^\n]*\n([\s\S]*?)[ \t]*// AI-ONLY-END[^\n]*\n"
)

# 行尾孤立的 cfg 标注（AI 版里给普通版保留的代码用 #\[cfg(not(...))\] 表达，
# 不会被这条规则误删）。
# 注意：Rust 的标注是 `#[cfg(...)]`，`#` 后面还有一个 `[`，正则里不能漏。
BARE_CFG_AI = re.compile(r"[ \t]*#\[[ \t]*cfg\(feature = \"ai\"\)\][ \t]*\n")

# 只删 cfg 标注本身（连带它上面的普通注释行），不删后面的代码。
COMMENT_AND_CFG_AI = re.compile(
    r"[ \t]*//[^\n]*\n[ \t]*#\[[ \t]*cfg\(feature = \"ai\"\)\][ \t]*\n"
)


def strip_ai_blocks_everywhere(rust: str) -> None:
    """所有 .rs 文件：先删 AI-ONLY 成对区块。"""
    for dirpath, _dirnames, filenames in os.walk(os.path.join(rust, "src")):
        for name in filenames:
            if not name.endswith(".rs"):
                continue
            path = os.path.join(dirpath, name)
            text = read(path)
            stripped = AI_ONLY_BLOCK.sub("", text)
            if stripped != text:
                write(path, stripped)


def strip_rust(root: str) -> None:
    rust = os.path.join(root, "rust")
    if not os.path.isdir(rust):
        die(f"找不到 {rust}")

    # 1) Cargo.toml：去掉默认开启的 ai feature。
    #    保留 `ai = []` 的声明（源码里还有 `#[cfg(not(feature = "ai"))]`
    #    这类「普通版分支」，声明留着才不会触发 unexpected_cfgs 告警；
    #    普通版源码里已经**没有任何 AI 代码**，这个 feature 打开也是空操作。
    cargo = os.path.join(rust, "Cargo.toml")
    text = read(cargo)
    text = re.sub(r"default[ \t]*=[ \t]*\[\"ai\"\][ \t]*\n", "", text)
    write(cargo, text)

    # 2) 所有 .rs 文件：删 AI-ONLY 区块，再清残余的 cfg 标注
    strip_ai_blocks_everywhere(rust)
    for dirpath, _dirnames, filenames in os.walk(os.path.join(rust, "src")):
        for name in filenames:
            if not name.endswith(".rs"):
                continue
            path = os.path.join(dirpath, name)
            text = read(path)
            text = COMMENT_AND_CFG_AI.sub("", text)
            text = BARE_CFG_AI.sub("", text)
            write(path, text)

    # 3) session.rs：AI 版才有意义的提示符标记方法（普通版没有 AI 层，
    #    不需要覆盖用户的 PROMPT_COMMAND，也等不到这个标记）。
    session = os.path.join(rust, "src", "session.rs")
    if os.path.exists(session):
        text = read(session)
        # 区块删除后可能留下紧贴的文档注释；把孤立的注释行也清掉，
        # 避免普通版源码里出现指向不存在函数的说明。
        text = re.sub(
            r"\n/// 提示符标记前缀。[^\n]*\n(?=\n|///|fn |pub |#\[|struct |enum |impl |const |static |mod |use )",
            "\n",
            text,
        )
        text = re.sub(
            r"\n/// 是否 bash：[^\n]*\n(?=\n|///|fn |pub |#\[|struct |enum |impl |const |static |mod |use )",
            "\n",
            text,
        )
        # 文档注释与 cfg 标注都可能是 0 行（上一步的通用清理可能已经删掉
        # 紧贴在 cfg 上方的最后一行注释），所以都用 `*` 而不是 `+`。
        for pattern in (
            r"\n[ \t]*(?:///[^\n]*\n)*(?:[ \t]*#\[[^\n]*\]\n)*[ \t]*pub(?:\s+(?:async\s+)?fn) supports_prompt_marker[\s\S]*?\n    \}\n",
            r"\n[ \t]*(?:///[^\n]*\n)*(?:[ \t]*#\[[^\n]*\]\n)*[ \t]*pub(?:\s+(?:async\s+)?fn) prompt_marker_prefix[\s\S]*?\n    \}\n",
            r"\n[ \t]*(?:///[^\n]*\n)*(?:[ \t]*#\[[^\n]*\]\n)*[ \t]*fn marker_owner_matches[\s\S]*?\n    \}\n",
            r"\n[ \t]*(?:///[^\n]*\n)*(?:[ \t]*#\[[^\n]*\]\n)*[ \t]*pub(?:\s+(?:async\s+)?fn) wait_for_prompt[\s\S]*?\n    \}\n",
        ):
            text = re.sub(pattern, "\n", text)
        # wait_quiet 的文档里提到 wait_for_prompt；普通版没有后者，改掉这句说明。
        text = text.replace(
            "    /// bash 会话一律用 `wait_for_prompt`。\n",
            "    /// bash 会话在 AI 版里用提示符标记判断；普通版没有 AI，不走这条路径。\n",
        )
        write(session, text)

    # 4) 收尾断言：普通版源码里不允许再出现任何 AI feature 门控。
    #    这里宁可让构建失败，也不能交付一个「编译时跳过 AI」的假普通版。
    offenders = []
    for dirpath, _dirnames, filenames in os.walk(os.path.join(rust, "src")):
        for name in filenames:
            if not name.endswith(".rs"):
                continue
            path = os.path.join(dirpath, name)
            text = read(path)
            if 'cfg(feature = "ai")' in text or 'cfg!(feature = "ai")' in text:
                offenders.append(os.path.relpath(path, rust))
    if offenders:
        die("以下文件仍含 AI feature 门控: " + ", ".join(offenders))


def strip_web(root: str) -> None:
    web = os.path.join(root, "web")
    if not os.path.isdir(web):
        die(f"找不到 {web}")

    # 1) 空的桥接实现与接口搬到 src/ 根目录，然后整体删掉 ai/ 目录。
    source = os.path.join(web, "src")
    ai_dir = os.path.join(source, "ai")
    for name in ("bridge.ts", "bridge-null.ts"):
        shutil.copyfile(os.path.join(ai_dir, name), os.path.join(source, name))
    shutil.rmtree(ai_dir)

    # 2) 内置 Nerd Font 子集不是 AI 代码，两个版本都要有（误删会导致图标变方块）
    font = os.path.join(source, "fonts", "nerd.woff2")
    if not os.path.exists(font):
        die(f"普通版缺少内置 Nerd Font 子集: {font}")

    # 3) app.ts：bridge 换成固定的空实现
    app = os.path.join(source, "app.ts")
    if os.path.exists(app):
        text = read(app)
        text = text.replace("from './variant-bridge'", "from './bridge-null'")
        text = text.replace("from './ai/bridge'", "from './bridge'")
        write(app, text)

    # 4) 删掉变体入口（普通版固定用空实现）
    p = os.path.join(source, "variant-bridge.ts")
    if os.path.exists(p):
        os.remove(p)

    # 5) 收尾断言：普通版前端源码里不能再引用 ai/ 目录，也不能残留 AI 接线。
    ai_ref = re.compile(r"(?:from|import)\s+['\"]\./ai/")
    offenders = []
    for dirpath, _dirnames, filenames in os.walk(source):
        for name in filenames:
            if not name.endswith((".ts", ".css", ".html")):
                continue
            path = os.path.join(dirpath, name)
            text = read(path)
            if ai_ref.search(text):
                offenders.append(os.path.relpath(path, source))
    if offenders:
        die("普通版前端仍引用 ai/ 目录: " + ", ".join(offenders))


def main() -> None:
    if len(sys.argv) != 2:
        die("用法: python3 tools/strip-ai-source.py <普通版目录>")
    root = sys.argv[1]
    if not os.path.isdir(root):
        die(f"目录不存在: {root}")
    strip_rust(root)
    strip_web(root)
    print(f"strip-ai-source: {root} 已剥离为纯终端版本")


if __name__ == "__main__":
    main()
