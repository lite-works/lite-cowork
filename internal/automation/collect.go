package automation

import (
	"bytes"
	"encoding/xml"
	"io"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

// The article identifier of the News Editor app is the source id, a dash and
// the base 36 form of an FNV-1a hash over the UTF-16 code units of a stable
// key. The automation writes the same identifiers, so a scheduled draft and a
// story collected in the app are the same story.
func hashID(value string) string {
	hash := uint32(2166136261)
	for _, unit := range utf16.Encode([]rune(value)) {
		hash ^= uint32(unit)
		hash *= 16777619
	}
	return base36(hash)
}

func base36(value uint32) string {
	if value == 0 {
		return "0"
	}
	const digits = "0123456789abcdefghijklmnopqrstuvwxyz"
	var buffer [7]byte
	index := len(buffer)
	for value > 0 {
		index--
		buffer[index] = digits[value%36]
		value /= 36
	}
	return string(buffer[index:])
}

// entry is one story listed by a source.
type entry struct {
	title   string
	url     string
	date    string
	summary string
}

var (
	anchorPattern    = regexp.MustCompile(`(?is)<a\b([^>]*)>(.*?)</a>`)
	hrefPattern      = regexp.MustCompile(`(?is)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	imagePattern     = regexp.MustCompile(`(?is)<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	labelPattern     = regexp.MustCompile(`(?is)\b(?:aria-label|title)\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	paragraphTag     = regexp.MustCompile(`(?is)<p\b[^>]*>(.*?)</p>`)
	strippedBlocks   = regexp.MustCompile(`(?is)<(script|style|noscript|nav|header|footer|aside|form|button)\b[^>]*>.*?</(?:script|style|noscript|nav|header|footer|aside|form|button)>`)
	tagPattern       = regexp.MustCompile(`(?s)<[^>]*>`)
	entityPattern    = regexp.MustCompile(`&(?:#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);`)
	metaTagPattern   = regexp.MustCompile(`(?is)<meta\b[^>]*>`)
	timeTagPattern   = regexp.MustCompile(`(?is)<time\b[^>]*>`)
	attributePattern = regexp.MustCompile(`(?is)([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
)

// plainText removes markup and collapses whitespace.
func plainText(value string) string {
	return strings.Join(strings.Fields(entityPattern.ReplaceAllString(tagPattern.ReplaceAllString(value, " "), " ")), " ")
}

func decodeEntities(value string) string {
	return entityPattern.ReplaceAllStringFunc(value, func(match string) string {
		body := match[1 : len(match)-1]
		if strings.HasPrefix(body, "#") {
			digits := body[1:]
			base := 10
			if len(digits) > 0 && (digits[0] == 'x' || digits[0] == 'X') {
				base = 16
				digits = digits[1:]
			}
			if code, err := strconvParseInt(digits, base, 32); err == nil && validCodePoint(code) {
				return string(rune(code))
			}
			return match
		}
		switch strings.ToLower(body) {
		case "amp":
			return "&"
		case "lt":
			return "<"
		case "gt":
			return ">"
		case "quot":
			return "\""
		case "apos", "#39":
			return "'"
		case "nbsp":
			return " "
		}
		return match
	})
}

func strconvParseInt(value string, base, size int) (int64, error) {
	if value == "" {
		return 0, errInvalidNumber
	}
	var result int64
	for _, r := range value {
		digit := int64(-1)
		switch {
		case r >= '0' && r <= '9':
			digit = int64(r - '0')
		case base == 16 && r >= 'a' && r <= 'f':
			digit = int64(r-'a') + 10
		case base == 16 && r >= 'A' && r <= 'F':
			digit = int64(r-'A') + 10
		}
		if digit < 0 || digit >= int64(base) {
			return 0, errInvalidNumber
		}
		result = result*int64(base) + digit
		if result > 1<<31 {
			return 0, errInvalidNumber
		}
	}
	return result, nil
}

// validCodePoint accepts the code points a document may carry.
func validCodePoint(code int64) bool {
	if code <= 0 || code > 0x10FFFF {
		return false
	}
	return code < 0xD800 || code > 0xDFFF
}

var errInvalidNumber = &numberError{}

type numberError struct{}

func (e *numberError) Error() string { return "not a number" }

// canonicalURL keeps only https links of an allowed host.
func canonicalURL(raw, base string, allowed []string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", false
	}
	if base != "" {
		resolved, err := url.Parse(base)
		if err != nil {
			return "", false
		}
		parsed = resolved.ResolveReference(parsed)
	}
	if parsed.Scheme != "https" || parsed.User != nil || parsed.Port() != "" {
		return "", false
	}
	host := strings.ToLower(parsed.Hostname())
	found := false
	for _, item := range allowed {
		if strings.EqualFold(item, host) {
			found = true
			break
		}
	}
	if !found {
		return "", false
	}
	parsed.Fragment = ""
	return parsed.String(), true
}

// publisherHost keeps only links of the publisher of the source.
func publisherHost(desc *Descriptor, source Source, link string) bool {
	parsed, err := url.Parse(link)
	if err != nil {
		return false
	}
	sourceHost := strings.ToLower(sourceHostOf(source.URL))
	host := strings.ToLower(parsed.Hostname())
	allowed := []string{sourceHost}
	if desc != nil {
		if list, ok := desc.PublisherAliases[sourceHost]; ok {
			allowed = list
		}
	}
	for _, item := range allowed {
		if strings.EqualFold(item, host) {
			return true
		}
	}
	return false
}

func sourceHostOf(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// parseFeed reads the items of an RSS or Atom document.
func parseFeed(document string, source Source, desc *Descriptor) []entry {
	root, err := parseXML([]byte(document))
	if err != nil {
		return nil
	}
	found := []entry{}
	for _, node := range findNodes(root, "item", "entry") {
		title := plainText(node.childText("title"))
		raw := node.childText("link")
		if href := node.childAttr("link", "href"); href != "" {
			raw = href
		}
		if raw == "" {
			raw = node.childText("guid")
		}
		link, ok := canonicalURL(raw, source.URL, desc.AllowedHosts)
		if !ok || !publisherHost(desc, source, link) {
			continue
		}
		summary := plainText(node.childText("description"))
		if summary == "" {
			summary = plainText(node.childText("summary"))
		}
		if summary == "" {
			summary = plainText(node.childText("encoded"))
		}
		date := node.childText("pubDate")
		if date == "" {
			date = node.childText("published")
		}
		if date == "" {
			date = node.childText("updated")
		}
		if date == "" {
			date = node.childText("date")
		}
		if title == "" || link == "" {
			continue
		}
		found = append(found, entry{title: trimText(title, 300), url: link, date: date, summary: summary})
	}
	return found
}

// parseIndex reads the links of an HTML index page.
func parseIndex(document string, source Source, desc *Descriptor) []entry {
	found := []entry{}
	seen := map[string]bool{}
	for _, match := range anchorPattern.FindAllStringSubmatch(document, -1) {
		attributes := match[1]
		href := firstGroup(hrefPattern.FindStringSubmatch(attributes))
		link, ok := canonicalURL(href, source.URL, desc.AllowedHosts)
		if !ok || !publisherHost(desc, source, link) {
			continue
		}
		parsed, err := url.Parse(link)
		if err != nil {
			continue
		}
		if source.Path != "" {
			pattern, err := regexp.Compile(source.Path)
			if err != nil {
				continue
			}
			if !pattern.MatchString(parsed.Path) {
				continue
			}
		}
		if source.Exclude != "" {
			pattern, err := regexp.Compile(source.Exclude)
			if err != nil {
				continue
			}
			if pattern.MatchString(parsed.Path) {
				continue
			}
		}
		if source.Query != "" && !parsed.Query().Has(source.Query) {
			continue
		}
		path := strings.ToLower(parsed.Path)
		skip := false
		for _, part := range desc.SkippedPaths {
			if strings.Contains(path, strings.ToLower(part)) {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		title := anchorTitle(attributes, match[2])
		if title == "" || len([]rune(title)) < 3 || seen[link] {
			continue
		}
		seen[link] = true
		found = append(found, entry{title: trimText(title, 300), url: link, date: indexEntryDate(attributes, match[2])})
	}
	return found
}

// indexEntryDate reads the publication date an index page carries next to a
// link, so a story of an index page can be ordered by its date.
func indexEntryDate(attributes, inner string) string {
	values := attributeValues(attributes)
	for _, name := range []string{"datetime", "data-date", "data-time", "data-published"} {
		if date := parseDate(values[name]); date != "" {
			return date
		}
	}
	for _, tag := range timeTagPattern.FindAllString(inner, -1) {
		if date := parseDate(attributeValues(tag)["datetime"]); date != "" {
			return date
		}
	}
	return ""
}

// extractDate reads the publication date of an article page. Only the
// metadata of the page counts, a date mentioned in the story does not.
func extractDate(document string) string {
	for _, tag := range metaTagPattern.FindAllString(document, -1) {
		values := attributeValues(tag)
		name := strings.ToLower(values["property"])
		if name == "" {
			name = strings.ToLower(values["name"])
		}
		if name == "" {
			name = strings.ToLower(values["itemprop"])
		}
		switch name {
		case "article:published_time", "og:published_time", "pubdate", "publishdate", "date", "dc.date", "dc.date.issued":
			if date := parseDate(values["content"]); date != "" {
				return date
			}
		}
	}
	for _, tag := range timeTagPattern.FindAllString(document, -1) {
		if date := parseDate(attributeValues(tag)["datetime"]); date != "" {
			return date
		}
	}
	return ""
}

// attributeValues reads the attributes of one tag.
func attributeValues(tag string) map[string]string {
	values := map[string]string{}
	for _, match := range attributePattern.FindAllStringSubmatch(tag, -1) {
		value := ""
		for _, group := range match[2:] {
			if group != "" {
				value = group
				break
			}
		}
		values[strings.ToLower(match[1])] = value
	}
	return values
}

// anchorTitle reads the visible title of a link.
func anchorTitle(attributes, inner string) string {
	title := ""
	if match := imagePattern.FindStringSubmatch(inner); match != nil {
		title = strings.TrimSpace(firstGroup(match))
	}
	if title == "" {
		if match := labelPattern.FindStringSubmatch(attributes); match != nil {
			title = strings.TrimSpace(firstGroup(match))
		}
	}
	if title == "" {
		title = plainText(inner)
	}
	switch strings.ToLower(title) {
	case "video", "watch", "photo", "gallery", "live":
		return ""
	}
	return title
}

func firstGroup(match []string) string {
	if match == nil {
		return ""
	}
	for _, group := range match[1:] {
		if group != "" {
			return group
		}
	}
	return ""
}

func trimText(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit])
}

// extractBody reads the readable body of an article page.
func extractBody(document string) string {
	cleaned := strippedBlocks.ReplaceAllString(document, "")
	paragraphs := []string{}
	for _, match := range paragraphTag.FindAllStringSubmatch(cleaned, -1) {
		text := plainText(decodeEntities(match[1]))
		if text != "" {
			paragraphs = append(paragraphs, text)
		}
	}
	if len(paragraphs) > 0 {
		return trimText(strings.Join(paragraphs, "\n\n"), 12000)
	}
	return trimText(plainText(decodeEntities(cleaned)), 12000)
}

// parseDate reads a publication date as the app formats it.
func parseDate(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	if len(value) == 10 && value[4] == '-' && value[7] == '-' {
		return value
	}
	layouts := []string{
		time.RFC1123Z, time.RFC1123, time.RFC3339, time.RFC822Z, time.RFC822,
		"Mon, 2 Jan 2006 15:04:05 -0700", "Mon, 2 Jan 2006 15:04:05 MST",
		"2006-01-02 15:04:05 -0700", "2006-01-02 15:04:05",
		"2006-01-02T15:04:05", "January 2, 2006", "Jan 2, 2006",
	}
	for _, layout := range layouts {
		if parsed, err := time.Parse(layout, value); err == nil {
			return edmontonDate(parsed)
		}
	}
	return ""
}

// edmontonDate formats a moment as the local editorial date.
func edmontonDate(moment time.Time) string {
	zone := time.FixedZone("America/Edmonton", -7*3600)
	return moment.In(zone).Format("2006-01-02")
}

// xmlNode is one node of a parsed feed document.
type xmlNode struct {
	name     string
	attrs    map[string]string
	text     string
	children []*xmlNode
}

func (n *xmlNode) childText(name string) string {
	for _, child := range n.children {
		if child.name == name {
			return strings.TrimSpace(child.text)
		}
	}
	return ""
}

func (n *xmlNode) childAttr(name, attr string) string {
	for _, child := range n.children {
		if child.name == name {
			return child.attrs[attr]
		}
	}
	return ""
}

// findNodes returns every node of a tree with one of the given names.
func findNodes(node *xmlNode, names ...string) []*xmlNode {
	found := []*xmlNode{}
	for _, child := range node.children {
		for _, name := range names {
			if child.name == name {
				found = append(found, child)
				break
			}
		}
		found = append(found, findNodes(child, names...)...)
	}
	return found
}

// parseXML reads a feed document into a generic tree.
func parseXML(data []byte) (*xmlNode, error) {
	decoder := xml.NewDecoder(bytes.NewReader(data))
	root := &xmlNode{name: "feed"}
	stack := []*xmlNode{root}
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			return root, nil
		}
		if err != nil {
			return nil, err
		}
		switch element := token.(type) {
		case xml.StartElement:
			node := &xmlNode{name: element.Name.Local, attrs: map[string]string{}}
			for _, attribute := range element.Attr {
				node.attrs[attribute.Name.Local] = attribute.Value
			}
			parent := stack[len(stack)-1]
			parent.children = append(parent.children, node)
			stack = append(stack, node)
		case xml.EndElement:
			if len(stack) > 1 {
				stack = stack[:len(stack)-1]
			}
		case xml.CharData:
			parent := stack[len(stack)-1]
			parent.text += string(element)
		}
	}
}
