# Link-only examples

Diagrams in this folder are not listed in the verifier's Examples menu. Open
one by adding `?example=<file name>` to the verifier's address:

```
https://<your-site>/index.html?example=my-diagram.puml
https://<your-site>/index.html?example=my-diagram        (tries .puml, .mmd, .d2, .txt)
```

The diagram replaces whatever is in the editor. The parameter is then removed
from the address bar, so reloading the page keeps any edits.

File names may use only letters, digits, `.`, `_` and `-`, and must sit
directly in this folder (no subfolders).

These files are not secret: anyone can browse this folder in the repository
or guess a URL. "Link-only" just means the page does not advertise them.
