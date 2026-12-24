package icon

import (
	"bytes"
	"encoding/binary"
	"image/png"
	"testing"
)

func TestWindowsICOContainsDecodableLogoSizes(t *testing.T) {
	data, err := WindowsICO()
	if err != nil {
		t.Fatal(err)
	}
	sizes := []int{16, 24, 32, 48, 64, 128, 256}
	if len(data) < 6+16*len(sizes) || int(binary.LittleEndian.Uint16(data[4:6])) != len(sizes) {
		t.Fatal("invalid Windows icon directory")
	}
	for i, size := range sizes {
		entry := data[6+16*i : 6+16*(i+1)]
		length := int(binary.LittleEndian.Uint32(entry[8:12]))
		offset := int(binary.LittleEndian.Uint32(entry[12:16]))
		if offset < 0 || length < 0 || offset > len(data)-length {
			t.Fatalf("invalid icon data for %d pixels", size)
		}
		image, err := png.Decode(bytes.NewReader(data[offset : offset+length]))
		if err != nil || image.Bounds().Dx() != size || image.Bounds().Dy() != size {
			t.Fatalf("invalid %d-pixel icon: %v", size, err)
		}
	}
}

func TestTemplateShowsPortraitWithoutTile(t *testing.T) {
	for _, state := range []string{"signed-in", "signed-out", "warning", "syncing"} {
		_, template, err := Images(state)
		if err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(template))
		if err != nil {
			t.Fatal(err)
		}
		// The sky above the wing should be clear, and the wing opaque.
		_, _, _, sky := img.At(20, 32).RGBA()
		_, _, _, wing := img.At(36, 102).RGBA()
		if sky != 0 || wing < 0xf000 {
			t.Errorf("%s template has sky alpha %d, wing alpha %d", state, sky, wing)
		}
	}
}
