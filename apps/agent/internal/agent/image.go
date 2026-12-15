package agent

// Images read for the model are shrunk here, on the machine, to the size the
// model uses anyway: a 4000-pixel photo or screenshot crosses the tunnel as a
// few hundred KB instead of several MB.

import (
	"bytes"
	"image"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	"image/png"
)

// maxImageBytes is the largest image sent as is (the model refuses more than 5 MB in base64).
const maxImageBytes = 3_750_000

type shrunkImage struct {
	data          []byte
	mime          string
	width, height int
}

// shrinkImage fits an image in edge×edge pixels. It returns nil when the image
// is already small enough (or cannot be decoded here, like WebP): send it as is.
func shrinkImage(buf []byte, edge int) *shrunkImage {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(buf))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil
	}
	if max(cfg.Width, cfg.Height) <= edge && len(buf) <= maxImageBytes {
		return nil
	}
	if int64(cfg.Width)*int64(cfg.Height) > 100_000_000 {
		return nil // too many pixels to decode safely
	}
	src, _, err := image.Decode(bytes.NewReader(buf))
	if err != nil {
		return nil
	}
	w, h := cfg.Width, cfg.Height
	if m := max(w, h); m > edge {
		w, h = max(1, w*edge/m), max(1, h*edge/m)
	}
	dst := downscale(src, w, h)
	var out bytes.Buffer
	mime := "image/jpeg"
	if format == "png" && !opaque(dst) {
		mime = "image/png"
		if png.Encode(&out, dst) != nil {
			return nil
		}
	} else {
		flat := image.NewRGBA(dst.Bounds())
		draw.Draw(flat, flat.Bounds(), image.White, image.Point{}, draw.Src)
		draw.Draw(flat, flat.Bounds(), dst, image.Point{}, draw.Over)
		if jpeg.Encode(&out, flat, &jpeg.Options{Quality: 85}) != nil {
			return nil
		}
	}
	if out.Len() >= len(buf) && len(buf) <= maxImageBytes {
		return nil // the file is smaller as it is (the model resizes it on its side)
	}
	return &shrunkImage{data: out.Bytes(), mime: mime, width: w, height: h}
}

func opaque(m *image.RGBA) bool {
	for i := 3; i < len(m.Pix); i += 4 {
		if m.Pix[i] != 0xff {
			return false
		}
	}
	return true
}

// downscale averages the source pixels that fall in each destination pixel.
func downscale(src image.Image, w, h int) *image.RGBA {
	b := src.Bounds()
	in := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(in, in.Bounds(), src, b.Min, draw.Src)
	sw, sh := b.Dx(), b.Dy()
	out := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		y0, y1 := y*sh/h, max((y+1)*sh/h, y*sh/h+1)
		for x := 0; x < w; x++ {
			x0, x1 := x*sw/w, max((x+1)*sw/w, x*sw/w+1)
			var r, g, bl, a, n uint64
			for yy := y0; yy < y1; yy++ {
				row := in.Pix[yy*in.Stride:]
				for xx := x0; xx < x1; xx++ {
					p := row[xx*4 : xx*4+4]
					r, g, bl, a = r+uint64(p[0]), g+uint64(p[1]), bl+uint64(p[2]), a+uint64(p[3])
					n++
				}
			}
			o := out.Pix[y*out.Stride+x*4:]
			o[0], o[1], o[2], o[3] = uint8(r/n), uint8(g/n), uint8(bl/n), uint8(a/n)
		}
	}
	return out
}
