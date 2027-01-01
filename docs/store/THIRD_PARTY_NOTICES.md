# 第三方组件与许可

本项目自己的代码采用 MIT，见随包的 `LICENSE`。下列声明只适用于相应组件，其作者未因此与本应用合作或为本应用背书。相同文件内容只存一份，各组件仍单独列名。

## 浏览器终端

[xterm.js](https://github.com/xtermjs/xterm.js) 提供终端渲染；插件用于尺寸适配、搜索、字符宽度、链接及 WebGL。版本与本项目 `web/package-lock.json` 对应。

| 组件/上游 | 许可 | 随包原文 |
| --- | --- | --- |
| [@xterm/addon-fit 0.11.0](https://www.npmjs.com/package/@xterm/addon-fit/v/0.11.0) | MIT | [LICENSE](licenses/LICENSE-e256f01188af52.txt) |
| [@xterm/addon-search 0.16.0](https://www.npmjs.com/package/@xterm/addon-search/v/0.16.0) | MIT | [LICENSE](licenses/LICENSE-689ceb10716bd7.txt) |
| [@xterm/addon-unicode11 0.9.0](https://www.npmjs.com/package/@xterm/addon-unicode11/v/0.9.0) | MIT | [LICENSE](licenses/LICENSE-e256f01188af52.txt) |
| [@xterm/addon-web-links 0.12.0](https://www.npmjs.com/package/@xterm/addon-web-links/v/0.12.0) | MIT | [LICENSE](licenses/LICENSE-689ceb10716bd7.txt) |
| [@xterm/addon-webgl 0.19.0](https://www.npmjs.com/package/@xterm/addon-webgl/v/0.19.0) | MIT | [LICENSE](licenses/LICENSE-21b975c3953200.txt) |
| [@xterm/xterm 6.0.0](https://www.npmjs.com/package/@xterm/xterm/v/6.0.0) | MIT | [LICENSE](licenses/LICENSE-b569f629d00f26.txt) |

## Rust 后端

以下是 `rust/Cargo.lock` 下，Linux x86_64 / aarch64、普通版和 AI 版的 `cargo tree -e normal,build` 并集，包括构建期/宏组件；并不表示这些工具在设备上运行。点击包名可查看源码、作者和发布日期，点击右栏查看本地版权或许可原文；具体授权条件以原文为准。serial 0.4.0 的发布包 README 署名 David Cuddeback，指向同一上游项目的 MIT 许可证，因此附上该项目 serial-core 0.4.0 中的原文。

| 组件/上游 | 包声明的许可表达式 | 许可及声明 |
| --- | --- | --- |
| [anyhow 1.0.104](https://crates.io/crates/anyhow/1.0.104) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [arrayvec 0.7.9](https://crates.io/crates/arrayvec/0.7.9) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-4da95ec4ecb65b.txt) |
| [atomic-waker 1.1.2](https://crates.io/crates/atomic-waker/1.1.2) | `Apache-2.0 OR MIT` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt)、[LICENSE-THIRD-PARTY](licenses/LICENSE-THIRD-PARTY-6226d0632e2e1a.txt) |
| [autocfg 1.5.1](https://crates.io/crates/autocfg/1.5.1) | `Apache-2.0 OR MIT` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-27995d58ad5c11.txt) |
| [axum 0.8.9](https://crates.io/crates/axum/0.8.9) | `MIT` | [LICENSE](licenses/LICENSE-6a13bc24a100a6.txt) |
| [axum-core 0.5.6](https://crates.io/crates/axum-core/0.5.6) | `MIT` | [LICENSE](licenses/LICENSE-008c87afcd2e62.txt) |
| [base64 0.22.1](https://crates.io/crates/base64/0.22.1) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-0dd882e53de115.txt) |
| [bitflags 1.3.2](https://crates.io/crates/bitflags/1.3.2) | `MIT/Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6485b8ed310d3f.txt) |
| [block-buffer 0.10.4](https://crates.io/crates/block-buffer/0.10.4) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a9040321c3712d.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-d5c22aa3118d24.txt) |
| [bytes 1.12.1](https://crates.io/crates/bytes/1.12.1) | `MIT` | [LICENSE](licenses/LICENSE-45f522cacecb10.txt) |
| [cfg-if 1.0.5](https://crates.io/crates/cfg-if/1.0.5) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-378f5840b258e2.txt) |
| [cpufeatures 0.2.17](https://crates.io/crates/cpufeatures/0.2.17) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a9040321c3712d.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-ae9baa7beea910.txt) |
| [crypto-common 0.1.7](https://crates.io/crates/crypto-common/0.1.7) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a9040321c3712d.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-3521672491a347.txt) |
| [data-encoding 2.11.1](https://crates.io/crates/data-encoding/2.11.1) | `MIT` | [LICENSE](licenses/LICENSE-b68ad1a3367b82.txt) |
| [digest 0.10.7](https://crates.io/crates/digest/0.10.7) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a9040321c3712d.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-9e0dfd2dd4173a.txt) |
| [downcast-rs 1.2.1](https://crates.io/crates/downcast-rs/1.2.1) | `MIT/Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-8173d5c29b4f95.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-fb252fecf98d9a.txt) |
| [errno 0.3.14](https://crates.io/crates/errno/0.3.14) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-8764a597675778.txt) |
| [filedescriptor 0.8.3](https://crates.io/crates/filedescriptor/0.8.3) | `MIT` | [LICENSE.md](licenses/LICENSE-md-191c46fcf52061.txt) |
| [form_urlencoded 1.2.2](https://crates.io/crates/form_urlencoded/1.2.2) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-20c7855c364d57.txt) |
| [futures-core 0.3.34](https://crates.io/crates/futures-core/0.3.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-275c491d6d1160.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6652c868f35dfe.txt) |
| [futures-macro 0.3.34](https://crates.io/crates/futures-macro/0.3.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-275c491d6d1160.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6652c868f35dfe.txt) |
| [futures-sink 0.3.34](https://crates.io/crates/futures-sink/0.3.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-275c491d6d1160.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6652c868f35dfe.txt) |
| [futures-task 0.3.34](https://crates.io/crates/futures-task/0.3.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-275c491d6d1160.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6652c868f35dfe.txt) |
| [futures-util 0.3.34](https://crates.io/crates/futures-util/0.3.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-275c491d6d1160.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6652c868f35dfe.txt) |
| [generic-array 0.14.7](https://crates.io/crates/generic-array/0.14.7) | `MIT` | [LICENSE](licenses/LICENSE-c09aae9d3c77b5.txt) |
| [getrandom 0.3.4](https://crates.io/crates/getrandom/0.3.4) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-aaff376532ea30.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-29e9fe5074bd27.txt) |
| [http 1.5.0](https://crates.io/crates/http/1.5.0) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-8bb1b50b0e5c93.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-dc91f8200e4b2a.txt) |
| [http-body 1.1.0](https://crates.io/crates/http-body/1.1.0) | `MIT` | [LICENSE](licenses/LICENSE-248378d0a3383c.txt) |
| [http-body-util 0.1.5](https://crates.io/crates/http-body-util/0.1.5) | `MIT` | [LICENSE](licenses/LICENSE-248378d0a3383c.txt) |
| [httparse 1.10.1](https://crates.io/crates/httparse/1.10.1) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-391a5396cec623.txt) |
| [httpdate 1.0.3](https://crates.io/crates/httpdate/1.0.3) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-4d10fe5f3aa176.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-934887691e05d6.txt) |
| [hyper 1.12.0](https://crates.io/crates/hyper/1.12.0) | `MIT` | [LICENSE](licenses/LICENSE-2d018904144947.txt) |
| [hyper-util 0.1.21](https://crates.io/crates/hyper-util/0.1.21) | `MIT` | [LICENSE](licenses/LICENSE-9e0a97848ea543.txt) |
| [ioctl-rs 0.1.6](https://crates.io/crates/ioctl-rs/0.1.6) | `MIT` | [LICENSE](licenses/LICENSE-871afd9d691846.txt) |
| [itoa 1.0.18](https://crates.io/crates/itoa/1.0.18) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [libc 0.2.191](https://crates.io/crates/libc/0.2.191) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-123a331b5dbf04.txt) |
| [log 0.4.34](https://crates.io/crates/log/0.4.34) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-6485b8ed310d3f.txt) |
| [matchit 0.8.4](https://crates.io/crates/matchit/0.8.4) | `MIT AND BSD-3-Clause` | [LICENSE](licenses/LICENSE-de701d0618d694.txt)、[LICENSE.httprouter](licenses/LICENSE-httprouter-162ce11ad71338.txt) |
| [memchr 2.8.3](https://crates.io/crates/memchr/2.8.3) | `Unlicense OR MIT` | [COPYING](licenses/COPYING-01c266bced4a43.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-0f96a83840e146.txt)、[UNLICENSE](licenses/UNLICENSE-7e12e5df4bae12.txt) |
| [memoffset 0.6.5](https://crates.io/crates/memoffset/0.6.5) | `MIT` | [LICENSE](licenses/LICENSE-3234ac55816264.txt) |
| [mime 0.3.17](https://crates.io/crates/mime/0.3.17) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-df9cfd06d8a44d.txt) |
| [mio 1.2.4](https://crates.io/crates/mio/1.2.4) | `MIT` | [LICENSE](licenses/LICENSE-07919255c7e047.txt) |
| [nix 0.25.1](https://crates.io/crates/nix/0.25.1) | `MIT` | [LICENSE](licenses/LICENSE-66e3ee1fa7f909.txt) |
| [once_cell 1.21.4](https://crates.io/crates/once_cell/1.21.4) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [percent-encoding 2.3.2](https://crates.io/crates/percent-encoding/2.3.2) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-b38f11f6096706.txt) |
| [pin-project-lite 0.2.17](https://crates.io/crates/pin-project-lite/0.2.17) | `Apache-2.0 OR MIT` | [LICENSE-APACHE](licenses/LICENSE-APACHE-0d542e0c8804e3.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [pin-utils 0.1.1](https://crates.io/crates/pin-utils/0.1.1) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a4db788775cb25.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-28802412d2bfba.txt) |
| [portable-pty 0.8.1](https://crates.io/crates/portable-pty/0.8.1) | `MIT` | [LICENSE.md](licenses/LICENSE-md-191c46fcf52061.txt) |
| [ppv-lite86 0.2.21](https://crates.io/crates/ppv-lite86/0.2.21) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-0218327e7a4807.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-4cada0bd02ea36.txt) |
| [proc-macro2 1.0.107](https://crates.io/crates/proc-macro2/1.0.107) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [quote 1.0.47](https://crates.io/crates/quote/1.0.47) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [rand 0.9.5](https://crates.io/crates/rand/0.9.5) | `MIT OR Apache-2.0` | [COPYRIGHT](licenses/COPYRIGHT-90eb64f0279b0d.txt)、[LICENSE-APACHE](licenses/LICENSE-APACHE-35242e7a83f698.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-209fbbe0ad52d9.txt) |
| [rand_chacha 0.9.0](https://crates.io/crates/rand_chacha/0.9.0) | `MIT OR Apache-2.0` | [COPYRIGHT](licenses/COPYRIGHT-90eb64f0279b0d.txt)、[LICENSE-APACHE](licenses/LICENSE-APACHE-35242e7a83f698.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-209fbbe0ad52d9.txt) |
| [rand_core 0.9.5](https://crates.io/crates/rand_core/0.9.5) | `MIT OR Apache-2.0` | [COPYRIGHT](licenses/COPYRIGHT-90eb64f0279b0d.txt)、[LICENSE-APACHE](licenses/LICENSE-APACHE-6df43f6f4b5d45.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-209fbbe0ad52d9.txt) |
| [ryu 1.0.23](https://crates.io/crates/ryu/1.0.23) | `Apache-2.0 OR BSL-1.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-BOOST](licenses/LICENSE-BOOST-c9bff757389221.txt) |
| [serde 1.0.229](https://crates.io/crates/serde/1.0.229) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [serde_core 1.0.229](https://crates.io/crates/serde_core/1.0.229) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [serde_derive 1.0.229](https://crates.io/crates/serde_derive/1.0.229) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [serde_json 1.0.154](https://crates.io/crates/serde_json/1.0.154) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [serde_path_to_error 0.1.20](https://crates.io/crates/serde_path_to_error/0.1.20) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [serde_urlencoded 0.7.1](https://crates.io/crates/serde_urlencoded/0.7.1) | `MIT/Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-b9eb266294324f.txt) |
| [serial 0.4.0](https://crates.io/crates/serial/0.4.0) | `MIT` | [同一上游 serial-rs 的 MIT 文本](licenses/LICENSE-871afd9d691846.txt) |
| [serial-core 0.4.0](https://crates.io/crates/serial-core/0.4.0) | `MIT` | [LICENSE](licenses/LICENSE-871afd9d691846.txt) |
| [serial-unix 0.4.0](https://crates.io/crates/serial-unix/0.4.0) | `MIT` | [LICENSE](licenses/LICENSE-871afd9d691846.txt) |
| [sha1 0.10.7](https://crates.io/crates/sha1/0.10.7) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a9040321c3712d.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-b4eb00df6e2a4d.txt) |
| [shell-words 1.1.1](https://crates.io/crates/shell-words/1.1.1) | `MIT/Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-848d7bf14c618c.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-f76b7831ee8f42.txt) |
| [signal-hook-registry 1.4.8](https://crates.io/crates/signal-hook-registry/1.4.8) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-503558bfefe66c.txt) |
| [slab 0.4.12](https://crates.io/crates/slab/0.4.12) | `MIT` | [LICENSE](licenses/LICENSE-8ce0830173fdac.txt) |
| [smallvec 1.16.4](https://crates.io/crates/smallvec/1.16.4) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-0b28172679e000.txt) |
| [socket2 0.6.5](https://crates.io/crates/socket2/0.6.5) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-378f5840b258e2.txt) |
| [syn 2.0.119](https://crates.io/crates/syn/2.0.119) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [syn 3.0.9](https://crates.io/crates/syn/3.0.9) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [sync_wrapper 1.0.2](https://crates.io/crates/sync_wrapper/1.0.2) | `Apache-2.0` | [LICENSE](licenses/LICENSE-APACHE-0d542e0c8804e3.txt) |
| [termios 0.2.2](https://crates.io/crates/termios/0.2.2) | `MIT` | [LICENSE](licenses/LICENSE-871afd9d691846.txt) |
| [thiserror 1.0.69](https://crates.io/crates/thiserror/1.0.69) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [thiserror 2.0.21](https://crates.io/crates/thiserror/2.0.21) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [thiserror-impl 1.0.69](https://crates.io/crates/thiserror-impl/1.0.69) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [thiserror-impl 2.0.21](https://crates.io/crates/thiserror-impl/2.0.21) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |
| [tokio 1.54.1](https://crates.io/crates/tokio/1.54.1) | `MIT` | [LICENSE](licenses/LICENSE-253cd04c671488.txt) |
| [tokio-macros 2.7.2](https://crates.io/crates/tokio-macros/2.7.2) | `MIT` | [LICENSE](licenses/LICENSE-0b83dc40cba89b.txt) |
| [tokio-tungstenite 0.29.0](https://crates.io/crates/tokio-tungstenite/0.29.0) | `MIT` | [LICENSE](licenses/LICENSE-fdd55e2b2da854.txt) |
| [tower 0.5.3](https://crates.io/crates/tower/0.5.3) | `MIT` | [LICENSE](licenses/LICENSE-4249c8e6c5ebb8.txt) |
| [tower-layer 0.3.3](https://crates.io/crates/tower-layer/0.3.3) | `MIT` | [LICENSE](licenses/LICENSE-4249c8e6c5ebb8.txt) |
| [tower-service 0.3.3](https://crates.io/crates/tower-service/0.3.3) | `MIT` | [LICENSE](licenses/LICENSE-4249c8e6c5ebb8.txt) |
| [tracing 0.1.44](https://crates.io/crates/tracing/0.1.44) | `MIT` | [LICENSE](licenses/LICENSE-898b1ae9821e98.txt) |
| [tracing-core 0.1.36](https://crates.io/crates/tracing-core/0.1.36) | `MIT` | [LICENSE](licenses/LICENSE-898b1ae9821e98.txt)、[src/spin/LICENSE](licenses/LICENSE-58545fed1565e4.txt) |
| [tungstenite 0.29.0](https://crates.io/crates/tungstenite/0.29.0) | `MIT OR Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-7fea0ee51a4ca5.txt) |
| [typenum 1.20.1](https://crates.io/crates/typenum/1.20.1) | `MIT OR Apache-2.0` | [LICENSE](licenses/LICENSE-db11fec9946737.txt)、[LICENSE-APACHE](licenses/LICENSE-APACHE-516b24e051bf56.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-a825bd853ab716.txt) |
| [unicode-ident 1.0.27](https://crates.io/crates/unicode-ident/1.0.27) | `(MIT OR Apache-2.0) AND Unicode-3.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt)、[LICENSE-UNICODE](licenses/LICENSE-UNICODE-f7db81051789b7.txt) |
| [version_check 0.9.5](https://crates.io/crates/version_check/0.9.5) | `MIT/Apache-2.0` | [LICENSE-APACHE](licenses/LICENSE-APACHE-a60eea81751453.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-b7e650f3fce5c5.txt) |
| [vte 0.15.0](https://crates.io/crates/vte/0.15.0) | `Apache-2.0 OR MIT` | [LICENSE-APACHE](licenses/LICENSE-APACHE-62c7a1e35f5640.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-e4c9b06fa850cb.txt) |
| [zerocopy 0.8.63](https://crates.io/crates/zerocopy/0.8.63) | `BSD-2-Clause OR Apache-2.0 OR MIT` | [LICENSE-APACHE](licenses/LICENSE-APACHE-9d185ac6703c4b.txt)、[LICENSE-BSD](licenses/LICENSE-BSD-83c1763356e822.txt)、[LICENSE-MIT](licenses/LICENSE-MIT-1a2f5c12ddc934.txt) |
| [zmij 1.0.23](https://crates.io/crates/zmij/1.0.23) | `MIT` | [LICENSE-MIT](licenses/LICENSE-MIT-23f18e03dc49df.txt) |

## 系统与字形

- 后端由 Rust 编译；标准库及其子组件许可由 [Rust 项目](https://github.com/rust-lang/rust/blob/master/COPYRIGHT) 独立维护。终端启动的系统 Shell、系统工具，以及可选的外部 tmux，并非随应用分发的独立安装包。
- 商店版使用设备提供的字体，不分发仓库手动安装版的自定义图标字体。该资产内的 SFNT 头标记为 **Pure Nerd Font 3.4.0 / Copyright (c) 2023, azurity**；[Pure Nerd Font](https://github.com/azurity/pure-nerd-font) 的包元数据标为 MIT，但底层来自 [Nerd Fonts 的多个字形集合](https://github.com/ryanoasis/nerd-fonts/blob/v3.4.0/license-audit.md)，不能把所有字形直接当作本项目 MIT 作品。商店版没有这些内置图标时，终端提示符中的私有字符是否能显示取决于用户设备的字体。
- AI 版提供协议客户端，并未内置或再分发所选服务商的模型、权重或商业许可证。
