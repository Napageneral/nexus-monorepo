package plaid

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"
)

// DecimalNumber preserves the provider's JSON number lexeme. It never passes
// through a binary floating-point representation.
type DecimalNumber struct {
	raw   string
	valid bool
}

func (n *DecimalNumber) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "null" {
		n.raw = ""
		n.valid = false
		return nil
	}
	canonical, err := canonicalDecimal(trimmed)
	if err != nil {
		return err
	}
	n.raw = canonical
	n.valid = true
	return nil
}

func (n DecimalNumber) Valid() bool {
	return n.valid
}

func (n DecimalNumber) String() string {
	return n.raw
}

// ExactMoney is an accounting-safe representation of a provider amount.
// MinorUnits is a base-10 integer string so values never overflow an int64.
type ExactMoney struct {
	Decimal            string `json:"decimal"`
	MinorUnits         string `json:"minor_units,omitempty"`
	CurrencyCode       string `json:"currency_code,omitempty"`
	CurrencyExponent   *int   `json:"currency_exponent,omitempty"`
	MinorUnitsExact    bool   `json:"minor_units_exact"`
	UnofficialCurrency bool   `json:"unofficial_currency,omitempty"`
}

func exactMoney(number DecimalNumber, isoCurrencyCode string, unofficialCurrencyCode string) (*ExactMoney, error) {
	if !number.Valid() {
		return nil, nil
	}

	code := strings.ToUpper(strings.TrimSpace(isoCurrencyCode))
	unofficial := false
	if code == "" {
		code = strings.TrimSpace(unofficialCurrencyCode)
		unofficial = code != ""
	}

	money := &ExactMoney{
		Decimal:            number.String(),
		CurrencyCode:       code,
		MinorUnitsExact:    false,
		UnofficialCurrency: unofficial,
	}

	exponent, known := currencyExponent(code)
	if !known || unofficial {
		return money, nil
	}
	money.CurrencyExponent = &exponent
	minorUnits, exact, err := decimalToMinorUnits(number.String(), exponent)
	if err != nil {
		return nil, err
	}
	money.MinorUnitsExact = exact
	if exact {
		money.MinorUnits = minorUnits
	}
	return money, nil
}

func currencyExponent(code string) (int, bool) {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "BHD", "JOD", "KWD", "OMR", "TND":
		return 3, true
	case "JPY", "KRW", "VND":
		return 0, true
	case "AUD", "CAD", "CHF", "CNY", "EUR", "GBP", "HKD", "INR", "MXN", "NZD", "SEK", "SGD", "USD":
		return 2, true
	default:
		return 0, false
	}
}

func canonicalDecimal(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("empty decimal")
	}

	sign := ""
	if s[0] == '-' {
		sign = "-"
		s = s[1:]
	}
	exponent := 0
	if index := strings.IndexAny(s, "eE"); index >= 0 {
		exponentText := s[index+1:]
		s = s[:index]
		parsed, err := strconv.Atoi(exponentText)
		if err != nil || parsed < -1000 || parsed > 1000 {
			return "", fmt.Errorf("invalid decimal exponent %q", raw)
		}
		exponent = parsed
	}

	integerPart, fractionPart, hasPoint := strings.Cut(s, ".")
	if !allDigits(integerPart) || (hasPoint && !allDigits(fractionPart)) {
		return "", fmt.Errorf("invalid decimal %q", raw)
	}
	if len(integerPart) > 1 && integerPart[0] == '0' {
		return "", fmt.Errorf("invalid leading zero in decimal %q", raw)
	}

	digits := integerPart + fractionPart
	decimalPosition := len(integerPart) + exponent
	switch {
	case decimalPosition <= 0:
		integerPart = "0"
		fractionPart = strings.Repeat("0", -decimalPosition) + digits
	case decimalPosition >= len(digits):
		integerPart = digits + strings.Repeat("0", decimalPosition-len(digits))
		fractionPart = ""
	default:
		integerPart = digits[:decimalPosition]
		fractionPart = digits[decimalPosition:]
	}

	normalized := strings.TrimLeft(integerPart, "0")
	if normalized == "" {
		normalized = "0"
	}
	fractionPart = strings.TrimRight(fractionPart, "0")
	if fractionPart != "" {
		normalized += "." + fractionPart
	}
	if normalized == "0" {
		sign = ""
	}
	return sign + normalized, nil
}

func decimalToMinorUnits(decimal string, exponent int) (string, bool, error) {
	if exponent < 0 || exponent > 9 {
		return "", false, fmt.Errorf("unsupported currency exponent %d", exponent)
	}
	canonical, err := canonicalDecimal(decimal)
	if err != nil {
		return "", false, err
	}
	sign := ""
	if strings.HasPrefix(canonical, "-") {
		sign = "-"
		canonical = strings.TrimPrefix(canonical, "-")
	}
	integerPart, fractionPart, _ := strings.Cut(canonical, ".")
	if len(fractionPart) > exponent {
		return "", false, nil
	}
	fractionPart += strings.Repeat("0", exponent-len(fractionPart))
	minor := strings.TrimLeft(integerPart+fractionPart, "0")
	if minor == "" {
		minor = "0"
		sign = ""
	}
	return sign + minor, true, nil
}

func allDigits(value string) bool {
	for _, char := range value {
		if !unicode.IsDigit(char) || char > unicode.MaxASCII {
			return false
		}
	}
	return value != ""
}

func canonicalJSON(raw json.RawMessage) ([]byte, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err == nil {
			return nil, fmt.Errorf("multiple JSON values")
		}
		return nil, err
	}
	return json.Marshal(value)
}
