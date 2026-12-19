# Plano

## R1 — Entrar e comprar
## M1 — Login
Pessoas entram com e-mail.
- exit_check: cmd: npm test; acs: AC-1

### T-001 Formulário de login
- status: todo
- deps:
- type: feature
- acceptance:
  - AC-1: e-mail inválido mostra erro
- test_notes: unit
- files: src/login.ts

### T-002 Sessão
- status: todo
- deps: T-001
- type: feature
- acceptance:
  - AC-1: sessão dura 1h
- files: src/session.ts

## M2 — Carrinho
Adicionar itens.
- exit_check: acs: AC-2

### T-003 Carrinho
- status: todo
- deps: T-002
- type: feature
- acceptance:
  - AC-2: soma itens
- files: src/cart.ts

## R2 — Pagamentos
## M3 — Checkout
Pagar.
- exit_check: acs: AC-2

### T-004 Checkout
- status: todo
- deps:
- type: feature
- acceptance:
  - AC-2: paga
- files: src/pay.ts

### T-005 Recibo
- status: todo
- deps: T-004
- type: feature
- acceptance:
  - AC-2: recibo
- files: src/receipt.ts
