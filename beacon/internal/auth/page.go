package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"html/template"
	"net/http"
	"strings"
	"sync"

	"github.com/transilvlad/robin-admin/beacon/branding"
	"github.com/transilvlad/robin-admin/beacon/internal/icon"
)

const pageStyle = `
:root{color-scheme:light dark;--bg:#f4f4f4;--card:#fff;--text:#1a1a1a;--muted:#666;--border:#e9e9e9;--ok:#44a83a;--no:#dc2626;--brand:#fe8502}
@media (prefers-color-scheme:dark){:root{--bg:#1a1a1a;--card:#2d2d2d;--text:#f4f4f4;--muted:#999;--border:#424146}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-top:4px solid var(--brand);border-radius:16px;padding:40px 32px;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.08)}
.logo{position:relative;width:88px;height:88px;margin:0 auto 20px}
.logo img{width:88px;height:88px;display:block}
.badge{position:absolute;right:-4px;bottom:-4px;width:32px;height:32px;border-radius:50%;border:3px solid var(--card);color:#fff;font-size:17px;font-weight:700;line-height:26px}
.ok{background:var(--ok)}.no{background:var(--no)}
h1{margin:0 0 8px;font-size:22px;font-weight:600}
p{margin:0;color:var(--muted)}
.hint{margin-top:24px;padding-top:16px;border-top:1px solid var(--border);font-size:14px}
`

var pageTemplate = template.Must(template.New("page").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{.Name}}</title><style>{{.Style}}</style></head>
<body><main>
<div class="logo">{{if .Logo}}<img src="{{.Logo}}" alt="{{.Name}}">{{end}}<span class="badge {{.Badge}}" aria-hidden="true">{{.Mark}}</span></div>
<h1>{{.Title}}</h1>
<p>{{.Message}}</p>
<p class="hint">You can close this browser tab and return to {{.Name}}.</p>
</main></body></html>`))

var (
	logoOnce sync.Once
	logoURI  template.URL
	styleCSP = func() string {
		sum := sha256.Sum256([]byte(pageStyle))
		return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
	}()
)

func logo() template.URL {
	logoOnce.Do(func() {
		if data, err := icon.PNG(176); err == nil {
			logoURI = template.URL("data:image/png;base64," + base64.StdEncoding.EncodeToString(data))
		}
	})
	return logoURI
}

func writeResultPage(w http.ResponseWriter, denied bool) {
	data := struct {
		Style                             template.CSS
		Logo                              template.URL
		Name, Badge, Mark, Title, Message string
	}{Style: template.CSS(pageStyle), Logo: logo(), Name: branding.Name, Badge: "ok", Mark: "✓",
		Title: branding.Name + " is connected", Message: "Your device was approved. " + branding.Name + " will keep your address up to date."}
	if denied {
		data.Badge, data.Mark = "no", "✕"
		data.Title, data.Message = "Sign-in declined", "This device was not approved. "+branding.Name+" remains signed out."
	}
	var page strings.Builder
	if err := pageTemplate.Execute(&page, data); err != nil {
		http.Error(w, "You can close this browser tab and return to "+branding.Name+".", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Security-Policy",
		"default-src 'none'; style-src "+styleCSP+"; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(page.String()))
}
