package icon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"runtime"

	"golang.org/x/image/draw"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

// PNG returns the logo scaled to a square of the given size.
func PNG(size int) ([]byte, error) {
	source, err := png.Decode(bytes.NewReader(branding.Icon))
	if err != nil {
		return nil, err
	}
	dst := image.NewNRGBA(image.Rect(0, 0, size, size))
	draw.CatmullRom.Scale(dst, dst.Bounds(), source, source.Bounds(), draw.Src, nil)
	var out bytes.Buffer
	if err := png.Encode(&out, dst); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func Images(state string) (regular, template []byte, err error) {
	source, err := png.Decode(bytes.NewReader(branding.Icon))
	if err != nil {
		return nil, nil, err
	}
	dst := image.NewNRGBA(image.Rect(0, 0, 128, 128))
	draw.CatmullRom.Scale(dst, dst.Bounds(), source, source.Bounds(), draw.Src, nil)
	if state == "signed-out" {
		for i := 0; i < len(dst.Pix); i += 4 {
			gray := byte((uint16(dst.Pix[i])*30 + uint16(dst.Pix[i+1])*59 + uint16(dst.Pix[i+2])*11) / 100)
			dst.Pix[i], dst.Pix[i+1], dst.Pix[i+2] = gray, gray, gray
		}
	}
	if state == "warning" || state == "syncing" {
		badge := color.NRGBA{R: 220, G: 38, B: 38, A: 255}
		if state == "syncing" {
			badge = color.NRGBA{R: 37, G: 99, B: 235, A: 255}
		}
		for y := 90; y < 126; y++ {
			for x := 90; x < 126; x++ {
				if (x-108)*(x-108)+(y-108)*(y-108) <= 17*17 {
					dst.SetNRGBA(x, y, badge)
				}
			}
		}
	}
	mono := image.NewNRGBA(dst.Bounds())
	for y := 0; y < 128; y++ {
		for x := 0; x < 128; x++ {
			pixel := dst.NRGBAAt(x, y)
			// Template icons use alpha only. Fade the pale tile and white
			// plumage away, including the edges around the portrait.
			luma := (int(pixel.R)*30 + int(pixel.G)*59 + int(pixel.B)*11) / 100
			coverage := min(48, max(0, 210-luma))
			pixel.A = uint8(int(pixel.A) * coverage / 48)
			mono.SetNRGBA(x, y, color.NRGBA{A: pixel.A})
		}
	}
	var regularPNG, templatePNG bytes.Buffer
	if err := png.Encode(&regularPNG, dst); err != nil {
		return nil, nil, err
	}
	if err := png.Encode(&templatePNG, mono); err != nil {
		return nil, nil, err
	}
	if runtime.GOOS != "windows" {
		return regularPNG.Bytes(), templatePNG.Bytes(), nil
	}
	var ico bytes.Buffer
	_ = binary.Write(&ico, binary.LittleEndian, uint16(0))
	_ = binary.Write(&ico, binary.LittleEndian, uint16(1))
	_ = binary.Write(&ico, binary.LittleEndian, uint16(1))
	ico.Write([]byte{128, 128, 0, 0})
	_ = binary.Write(&ico, binary.LittleEndian, uint16(1))
	_ = binary.Write(&ico, binary.LittleEndian, uint16(32))
	_ = binary.Write(&ico, binary.LittleEndian, uint32(regularPNG.Len()))
	_ = binary.Write(&ico, binary.LittleEndian, uint32(22))
	ico.Write(regularPNG.Bytes())
	return ico.Bytes(), templatePNG.Bytes(), nil
}

// WindowsICO embeds the same logo at the sizes used by Windows Explorer.
func WindowsICO() ([]byte, error) {
	source, err := png.Decode(bytes.NewReader(branding.Icon))
	if err != nil {
		return nil, err
	}
	sizes := []int{16, 24, 32, 48, 64, 128, 256}
	images := make([][]byte, 0, len(sizes))
	for _, size := range sizes {
		resized := image.NewNRGBA(image.Rect(0, 0, size, size))
		draw.CatmullRom.Scale(resized, resized.Bounds(), source, source.Bounds(), draw.Src, nil)
		var data bytes.Buffer
		if err := png.Encode(&data, resized); err != nil {
			return nil, err
		}
		images = append(images, data.Bytes())
	}
	var ico bytes.Buffer
	_ = binary.Write(&ico, binary.LittleEndian, uint16(0))
	_ = binary.Write(&ico, binary.LittleEndian, uint16(1))
	_ = binary.Write(&ico, binary.LittleEndian, uint16(len(images)))
	offset := 6 + 16*len(images)
	for i, data := range images {
		size := byte(sizes[i] % 256)
		ico.Write([]byte{size, size, 0, 0})
		_ = binary.Write(&ico, binary.LittleEndian, uint16(1))
		_ = binary.Write(&ico, binary.LittleEndian, uint16(32))
		_ = binary.Write(&ico, binary.LittleEndian, uint32(len(data)))
		_ = binary.Write(&ico, binary.LittleEndian, uint32(offset))
		offset += len(data)
	}
	for _, data := range images {
		_, _ = ico.Write(data)
	}
	return ico.Bytes(), nil
}
