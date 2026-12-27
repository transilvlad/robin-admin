package branding

import (
	"bytes"
	"fmt"
	"image/png"
	"testing"
)

func TestParseRefusesValuesUnsafeInFilesAndScripts(t *testing.T) {
	const good = `{"name":%q,"macosBundleId":%q,"windowsAppId":%q}`
	for _, test := range []struct {
		name, bundle, app string
		valid             bool
	}{
		{"Acme Connect", "com.acme.connect", "Acme.Connect", true},
		{"Café 2", "com.acme.connect", "Acme.Connect", true},
		{"", "com.acme.connect", "Acme.Connect", false},
		{"Acme ", "com.acme.connect", "Acme.Connect", false},
		{"../Acme", "com.acme.connect", "Acme.Connect", false},
		{"Acme's", "com.acme.connect", "Acme.Connect", false},
		{"A<b>", "com.acme.connect", "Acme.Connect", false},
		{"Acme\nExec=x", "com.acme.connect", "Acme.Connect", false},
		{"Acme", "acme", "Acme.Connect", false},
		{"Acme", "com.acme.connect", "Acme Connect", false},
	} {
		if _, err := parse([]byte(fmt.Sprintf(good, test.name, test.bundle, test.app))); (err == nil) != test.valid {
			t.Errorf("%q %q %q: valid = %v, want %v (%v)", test.name, test.bundle, test.app, err == nil, test.valid, err)
		}
	}
}

func TestIconIsSquarePNG(t *testing.T) {
	size, err := png.DecodeConfig(bytes.NewReader(Icon))
	if err != nil {
		t.Fatal(err)
	}
	if size.Width != size.Height || size.Width < 512 {
		t.Fatalf("icon.png is %dx%d; use a square of at least 512 pixels", size.Width, size.Height)
	}
}
