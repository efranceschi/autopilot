# Classificação de documentos

Versão da classificação: 3

## Decisão: a versão só muda quando o resultado antigo deixa de valer

Um documento de outra versão volta para a fila, e refazer o acervo inteiro leva cerca de 12 horas com o serviço parado. Por isso, uma categoria nova que só pega o que antes caía em "outros" entra sem mudar a versão.
