package pipeline

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"regexp"
	"strings"
)

//go:embed bridge_contract.json
var bridgeContractJSON []byte

// BridgeVersion is announced at readiness; Bun refuses any other version.
var BridgeVersion = bridgeContract.Version

var bridgeContract = loadBridgeContract()

type bridgeOperation struct {
	Request           any  `json:"request"`
	Response          any  `json:"response"`
	Usage             bool `json:"usage"`
	AfterCancellation bool `json:"afterCancellation"`
}

type bridgeDeclaration struct {
	Version      int    `json:"version"`
	ResumeHeader string `json:"resumeHeader"`
	Limits       struct {
		RequestBytes          int64 `json:"requestBytes"`
		ResponseBytes         int64 `json:"responseBytes"`
		ResultBytes           int64 `json:"resultBytes"`
		AssessmentResultBytes int64 `json:"assessmentResultBytes"`
	} `json:"limits"`
	Usage struct {
		Suffix  string `json:"suffix"`
		Request any    `json:"request"`
	} `json:"usage"`
	Rejection struct {
		Status int `json:"status"`
		Body   any `json:"body"`
	} `json:"rejection"`
	Schemas    map[string]map[string]any  `json:"schemas"`
	Operations map[string]bridgeOperation `json:"operations"`
}

func loadBridgeContract() bridgeDeclaration {
	var contract bridgeDeclaration
	if err := json.Unmarshal(bridgeContractJSON, &contract); err != nil {
		panic("invalid bridge_contract.json: " + err.Error())
	}
	limits := contract.Limits
	if contract.Version <= 0 || contract.ResumeHeader == "" || contract.Usage.Suffix == "" || contract.Rejection.Status == 200 {
		panic("invalid bridge_contract.json: expected a version, resume header, usage suffix and rejection status")
	}
	if limits.AssessmentResultBytes <= 0 || limits.ResultBytes < limits.AssessmentResultBytes ||
		limits.RequestBytes <= limits.ResultBytes || limits.ResponseBytes <= 0 {
		panic("invalid bridge_contract.json: requests must exceed results, which must hold assessments")
	}
	schemas := []any{contract.Usage.Request, contract.Rejection.Body}
	for _, fields := range contract.Schemas {
		schemas = append(schemas, fields)
	}
	name := regexp.MustCompile(`^[a-z]+(/[a-z]+)?$`)
	for operation, declared := range contract.Operations {
		if !name.MatchString(operation) {
			panic("invalid bridge_contract.json: invalid operation name " + operation)
		}
		schemas = append(schemas, declared.Request, declared.Response)
	}
	for _, schema := range schemas {
		if !contract.validSchema(schema, false) {
			panic("invalid bridge_contract.json: unknown schema or type")
		}
	}
	return contract
}

var bridgeTypes = map[string]func(any) bool{
	"json":    func(any) bool { return true },
	"null":    func(value any) bool { return value == nil },
	"string":  func(value any) bool { _, ok := value.(string); return ok },
	"number":  func(value any) bool { _, ok := value.(float64); return ok },
	"boolean": func(value any) bool { _, ok := value.(bool); return ok },
	"array":   func(value any) bool { _, ok := value.([]any); return ok },
	"object":  func(value any) bool { _, ok := value.(map[string]any); return ok },
}

func (c bridgeDeclaration) validSchema(schema any, field bool) bool {
	switch schema := schema.(type) {
	case string:
		if field {
			schema = strings.TrimSuffix(schema, "?")
		}
		if reference, ok := strings.CutPrefix(schema, "#"); ok {
			_, ok = c.Schemas[reference]
			return ok
		}
		return bridgeTypes[schema] != nil
	case map[string]any:
		for _, fieldSchema := range schema {
			if _, ok := fieldSchema.(string); !ok || !c.validSchema(fieldSchema, true) {
				return false
			}
		}
		return true
	}
	return false
}

// conforms checks declared fields only, so receivers ignore additive fields.
func (c bridgeDeclaration) conforms(schema any, value any) bool {
	switch schema := schema.(type) {
	case string:
		if reference, ok := strings.CutPrefix(schema, "#"); ok {
			return c.conforms(map[string]any(c.Schemas[reference]), value)
		}
		return bridgeTypes[schema](value)
	case map[string]any:
		object, ok := value.(map[string]any)
		if !ok {
			return false
		}
		for field, fieldSchema := range schema {
			declared := fieldSchema.(string)
			member, present := object[field]
			if optional, ok := strings.CutSuffix(declared, "?"); ok {
				if present && !c.conforms(optional, member) {
					return false
				}
			} else if !present || !c.conforms(declared, member) {
				return false
			}
		}
		return true
	}
	return false
}

func (c bridgeDeclaration) decodes(schema any, body []byte) bool {
	var value any
	return json.Unmarshal(body, &value) == nil && c.conforms(schema, value)
}

// operation resolves a callback name, including the usage variant of a model
// completion. A completion is only declared with its usage receipt.
func (c bridgeDeclaration) operation(name string) (bridgeOperation, bool) {
	base, usage := strings.CutSuffix(name, c.Usage.Suffix)
	declared, ok := c.Operations[base]
	if !ok || declared.Usage != usage {
		return bridgeOperation{}, false
	}
	return declared, true
}

// encodeBridgeMessage leaves <, > and & unescaped. HTML escaping expands each
// to six bytes, which can push a valid result past the encoded request limit.
func encodeBridgeMessage(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n")), nil
}
