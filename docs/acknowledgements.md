# Acknowledgements & licenses

Braid is MIT licensed. See [LICENSE](https://github.com/braidjs/braid/blob/main/LICENSE).

## web-fragments

Braid began as a successor to [web-fragments](https://github.com/web-fragments/web-fragments),
and some of its code is derived from that project: parts of the compat adapter (realm patches,
script execution, the fragment boundary, the document facade and its WebIDL surface), the realm
manager, and their selector and assertion utilities, all in `@braidlabs/core`. Every source file
that contains web-fragments code carries the notice below at its top, and so do the compiled files
published in `@braidlabs/core`. The gateway was written anew, but its design follows the
web-fragments gateway.

Thank you to the web-fragments authors for the idea and the code.

```text
MIT License

Copyright (c) Web Fragment Authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
