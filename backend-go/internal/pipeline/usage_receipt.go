package pipeline

import (
	_ "embed"
	"encoding/json"
	"reflect"
	"regexp"
	"strconv"
)

//go:embed usage_receipt.json
var usageReceiptJSON []byte

var usageBodyType, usageHeaderNames = loadUsageReceiptContract()

func projectUsageBody(body json.RawMessage) (any, error) {
	projected := reflect.New(usageBodyType).Interface()
	return projected, json.Unmarshal(body, projected)
}

func loadUsageReceiptContract() (reflect.Type, []string) {
	var contract struct {
		Body struct {
			RequestID     string `json:"requestId"`
			Usage         string `json:"usage"`
			CostBreakdown string `json:"costBreakdown"`
			Currency      string `json:"currency"`
		} `json:"body"`
		Headers struct {
			RequestIDs []string `json:"requestIds"`
			Cost       string   `json:"cost"`
		} `json:"headers"`
	}
	if err := json.Unmarshal(usageReceiptJSON, &contract); err != nil {
		panic("invalid usage_receipt.json: " + err.Error())
	}
	if len(contract.Headers.RequestIDs) == 0 {
		panic("invalid usage_receipt.json: expected request ID headers")
	}

	body := []string{contract.Body.RequestID, contract.Body.Usage, contract.Body.CostBreakdown, contract.Body.Currency}
	headers := append(contract.Headers.RequestIDs, contract.Headers.Cost)
	namePattern := regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
	for _, names := range [][]string{body, headers} {
		seen := make(map[string]bool, len(names))
		for _, name := range names {
			if !namePattern.MatchString(name) || seen[name] {
				panic("invalid usage_receipt.json: invalid or duplicate projected name " + strconv.Quote(name))
			}
			seen[name] = true
		}
	}

	// A struct lets encoding/json skip extraction content and preserves its
	// field matching rules and the exact JSON of each accounting value.
	fields := make([]reflect.StructField, len(body))
	for i, name := range body {
		fields[i] = reflect.StructField{
			Name: "Field" + strconv.Itoa(i),
			Type: reflect.TypeFor[json.RawMessage](),
			Tag:  reflect.StructTag(`json:"` + name + `,omitempty"`),
		}
	}
	return reflect.StructOf(fields), headers
}
