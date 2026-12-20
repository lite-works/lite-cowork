package server

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"path"
	"regexp"
	"strings"
	"unicode/utf8"

	"lile/internal/provider"
	"lile/internal/sandbox"
)

// The payload is generated locally by providerPayload. Keep its model and
// settings while replacing just the user message with multimodal content.
func withImages(body []byte, protocol, user string, images []sandbox.Attachment) ([]byte, error) {
	var payload object
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	field, textType := "messages", "text"
	if protocol == provider.ProtocolResponses {
		field, textType = "input", "input_text"
	}
	parts := []object{{"type": textType, "text": user}}
	for _, file := range images {
		mime := http.DetectContentType(file.Bytes)
		encoded := base64.StdEncoding.EncodeToString(file.Bytes)
		url := "data:" + mime + ";base64," + encoded
		switch protocol {
		case provider.ProtocolMessages:
			parts = append(parts, object{"type": "image", "source": object{"type": "base64", "media_type": mime, "data": encoded}})
		case provider.ProtocolResponses:
			parts = append(parts, object{"type": "input_image", "image_url": url})
		default:
			parts = append(parts, object{"type": "image_url", "image_url": object{"url": url}})
		}
	}
	messages, _ := payload[field].([]any)
	if len(messages) == 0 {
		return nil, errors.New("cannot attach image")
	}
	messages[len(messages)-1] = object{"role": "user", "content": parts}
	return json.Marshal(payload)
}

var officeParts = map[string]*regexp.Regexp{
	".docx": regexp.MustCompile(`^word/document\.xml$`),
	".pptx": regexp.MustCompile(`^ppt/slides/slide[0-9]+\.xml$`),
	".xlsx": regexp.MustCompile(`^xl/(sharedStrings|worksheets/sheet[0-9]+)\.xml$`),
}

// Extract text from document parts only, without opening external links,
// running macros or unpacking archive entries on the filesystem.
func attachmentText(a *sandbox.Attachment) (string, error) {
	parts := officeParts[strings.ToLower(path.Ext(a.Name))]
	if parts == nil {
		if !utf8.Valid(a.Bytes) || bytes.IndexByte(a.Bytes, 0) >= 0 {
			return "", errors.New("attach UTF-8 text, a supported image, DOCX, XLSX or PPTX")
		}
		return string(a.Bytes), nil
	}
	z, err := zip.NewReader(bytes.NewReader(a.Bytes), int64(len(a.Bytes)))
	if err != nil {
		return "", errors.New("invalid Office attachment")
	}
	remaining := int64(16 << 20)
	var out strings.Builder
	for _, file := range z.File {
		if !parts.MatchString(file.Name) {
			continue
		}
		if file.UncompressedSize64 > uint64(remaining) {
			return "", errors.New("Office attachment exceeds the extraction limit")
		}
		r, err := file.Open()
		if err != nil {
			return "", err
		}
		limited := &io.LimitedReader{R: r, N: remaining + 1}
		out.WriteString("\n" + file.Name + "\n")
		err = extractOfficeText(limited, &out)
		r.Close()
		if err != nil || limited.N == 0 || out.Len() > 2<<20 {
			return "", errors.New("invalid or oversized Office attachment")
		}
		remaining = limited.N - 1
	}
	if out.Len() == 0 {
		return "", errors.New("Office attachment has no supported document parts")
	}
	return out.String(), nil
}

func extractOfficeText(r io.Reader, out *strings.Builder) error {
	dec := xml.NewDecoder(r)
	for {
		token, err := dec.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		switch node := token.(type) {
		case xml.StartElement:
			switch node.Name.Local {
			case "c":
				for _, attr := range node.Attr {
					if attr.Name.Local == "r" || attr.Name.Local == "t" {
						out.WriteString(attr.Name.Local + "=" + attr.Value + " ")
					}
				}
			case "t", "v":
				var value string
				if err := dec.DecodeElement(&value, &node); err != nil {
					return err
				}
				out.WriteString(value)
			}
		case xml.EndElement:
			switch node.Name.Local {
			case "p", "row", "si":
				out.WriteByte('\n')
			case "c":
				out.WriteByte('\t')
			}
		}
	}
}
