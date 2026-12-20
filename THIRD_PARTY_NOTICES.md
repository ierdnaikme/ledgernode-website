# Third-party notices

The files under `web/vendor/` are third-party software, fetched by `scripts/vendor-fetch.sh` from
the npm registry at the exact versions and integrity hashes recorded in `web/vendor/manifest.json`.
Each package's licence file is vendored beside it unless noted.

## Preact

- Version: 11.2.0
- Licence: MIT (Copyright (c) 2015-present Jason Miller)
- Upstream: https://github.com/preactjs/preact
- Licence text: `web/vendor/preact/LICENSE`

## @preact/signals

- Version: 2.11.4
- Licence: MIT (Copyright (c) 2022-present Preact Team)
- Upstream: https://github.com/preactjs/signals
- Licence text: `web/vendor/preact-signals/LICENSE`

## @preact/signals-core

- Version: 1.14.5
- Licence: MIT (Copyright (c) 2022-present Preact Team)
- Upstream: https://github.com/preactjs/signals
- Licence text: `web/vendor/preact-signals-core/LICENSE`

## uqr

- Version: 0.1.3
- Licence: MIT (Copyright (c) Project Nayuki; Copyright (c) 2023 Anthony Fu)
- Upstream: https://github.com/unjs/uqr
- Licence text: `web/vendor/uqr/LICENSE`
- Why: the browser draws the pairing QR code itself, because the pairing secret must never reach
  the server. Only `encode` is used.

## Apache ECharts

- Version: 6.1.0
- Licence: Apache-2.0
- Upstream: https://github.com/apache/echarts
- Licence text: `web/vendor/echarts/LICENSE`
- The package's `NOTICE` file, verbatim (also at `web/vendor/echarts/NOTICE`):

    Apache ECharts
    Copyright 2017-2026 The Apache Software Foundation

    This product includes software developed at
    The Apache Software Foundation (https://www.apache.org/).

The vendored bundle `dist/echarts.esm.min.mjs` also contains code from other projects, identified by
the comments in the bundle and the package's own `licenses/` directory:

- ZRender, by Baidu Inc. (BSD-3-Clause). The bundle carries this comment: "ZRender, a high
  performance 2d drawing library. Copyright (c) 2013, Baidu Inc. All rights reserved. LICENSE
  https://github.com/ecomfe/zrender/blob/master/LICENSE". ZRender 6.1.0 is the version ECharts 6.1.0
  depends on. Its `LICENSE` from the 6.1.0 npm tarball (licence field `BSD-3-Clause`) reads:

    BSD 3-Clause License

    Copyright (c) 2017, Baidu Inc.
    All rights reserved.

    Redistribution and use in source and binary forms, with or without
    modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright notice, this
      list of conditions and the following disclaimer.

    * Redistributions in binary form must reproduce the above copyright notice,
      this list of conditions and the following disclaimer in the documentation
      and/or other materials provided with the distribution.

    * Neither the name of the copyright holder nor the names of its
      contributors may be used to endorse or promote products derived from
      this software without specific prior written permission.

    THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
    AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
    IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
    DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
    FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
    DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
    SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
    CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
    OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
    OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

- tslib, by Microsoft (0BSD). The bundle carries this comment, which is the 0BSD text:

    /*! *****************************************************************************
    Copyright (c) Microsoft Corporation.

    Permission to use, copy, modify, and/or distribute this software for any
    purpose with or without fee is hereby granted.

    THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
    REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
    AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
    INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
    LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
    OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
    PERFORMANCE OF THIS SOFTWARE.
    ***************************************************************************** */

- d3 (Mike Bostock, BSD-3-Clause). The ECharts package ships `licenses/LICENSE-d3`, vendored at
  `web/vendor/echarts/licenses/LICENSE-d3`. The minified bundle has no d3 comment; the file is kept
  because the package ships it.

## SQLite WebAssembly (@sqlite.org/sqlite-wasm)

- Version: 3.54.1-build1 (SQLite 3.54.1, source id
  `2026-10-16 14:45:20 555e07ef33f69a0957d24d8e555b702464a131d6f1607f4c3c1e4551e8e6ca76`, built with
  Emscripten 5.0.5)
- Upstream: https://github.com/sqlite/sqlite-wasm and https://sqlite.org/wasm
- Licences:
  - The SQLite C library, and the code in the bundle labelled as coming from sqlite.org, is in the
    public domain. The header of `web/vendor/sqlite-wasm/dist/index.mjs` says: "The author
    disclaims copyright to this source code. In place of a legal notice, here is a blessing: May you
    do good and not evil. May you find forgiveness for yourself and forgive others. May you share
    freely, never taking more than you give."
  - The same header says the Emscripten glue code is under the MIT and University of Illinois/NCSA
    licences (https://emscripten.org/docs/introducing_emscripten/emscripten_license.html).
  - The npm package `@sqlite.org/sqlite-wasm` declares `Apache-2.0` in its `package.json` (vendored
    at `web/vendor/sqlite-wasm/package.json`), and its README says "Apache 2.0". The package ships
    no separate LICENSE file; the Apache-2.0 text is the one in `web/vendor/echarts/LICENSE`.
