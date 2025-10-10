<script setup>
import { ref, onMounted, watch, onBeforeUnmount } from 'vue'
import monaco from '../monaco-helper'

let editor = null
const editorRef = ref(null)

const props = defineProps({
    modelValue: {
        type: String,
        required: true
    },
    language: {
        type: String,
        required: true
    },
    lineEnding: {
        type: String,
        default: 'LF',
        validator: value => ['LF', 'CRLF'].includes(value)
    }
})

const emit = defineEmits(['update:modelValue', 'update:lineEnding'])

const ENDING_TO_SEQUENCE = {
    LF: monaco.editor.EndOfLineSequence.LF,
    CRLF: monaco.editor.EndOfLineSequence.CRLF
}

function detectLineEnding(content = '') {
    if(content.includes('\r\n')) {
        return 'CRLF'
    }
    return 'LF'
}

function getModelLineEnding() {
    if(!editor) {
        return props.lineEnding
    }

    const model = editor.getModel()
    if(!model) {
        return props.lineEnding
    }

    const sequence = model.getEndOfLineSequence()
    return sequence === monaco.editor.EndOfLineSequence.CRLF ? 'CRLF' : 'LF'
}

function setModelLineEnding(lineEnding) {
    if(!editor) {
        return
    }

    const model = editor.getModel()
    if(!model) {
        return
    }

    const desiredSequence = ENDING_TO_SEQUENCE[lineEnding] ?? monaco.editor.EndOfLineSequence.LF
    if(model.getEndOfLineSequence() !== desiredSequence) {
        model.setEOL(desiredSequence)
    }
}

function setModelValue(value) {
    if(!editor) {
        return
    }

    const model = editor.getModel()
    if(!model) {
        return
    }

    const currentValue = editor.getValue()
    if(currentValue === value) {
        return
    }

    const selection = editor.getSelection()
    editor.pushUndoStop()
    editor.executeEdits('externalUpdate', [
        {
            range: model.getFullModelRange(),
            text: value
        }
    ])
    editor.pushUndoStop()
    if(selection) {
        editor.setSelection(selection)
    }
}

onMounted(() => {
    const initialValue = props.modelValue ?? ''
    const initialLineEnding = props.lineEnding || detectLineEnding(initialValue)

    editor = monaco.editor.create(editorRef.value, {
        value: initialValue,
        language: props.language,
        theme: 'vs-dark',
        padding: {
            top: 15
        },
        automaticLayout: true,
        wordWrap: 'on'
    })

    setModelLineEnding(initialLineEnding)
    emit('update:lineEnding', getModelLineEnding())

    const model = editor.getModel()
    if(model) {
        model.onDidChangeContent(() => {
            emit('update:modelValue', editor.getValue())
            const currentEnding = getModelLineEnding()
            if(currentEnding !== props.lineEnding) {
                emit('update:lineEnding', currentEnding)
            }
        })
    }

    editor.focus()
})

watch(() => props.language, newLanguage => {
    if(editor && editor.getModel()) {
        monaco.editor.setModelLanguage(editor.getModel(), newLanguage)
    }
})

watch(() => props.modelValue, newValue => {
    if(!editor) {
        return
    }

    const normalizedValue = newValue ?? ''
    if(editor.getValue() !== normalizedValue) {
        setModelValue(normalizedValue)
    }
})

watch(() => props.lineEnding, (newEnding, oldEnding) => {
    if(!editor || newEnding === oldEnding) {
        return
    }

    setModelLineEnding(newEnding)
})

onBeforeUnmount(() => {
    if(editor) {
        editor.dispose()
        editor = null
    }
})
</script>

<template>
    <div :ref="(element) => editorRef = element"></div>
</template>

<style>
/* from: https://stackoverflow.com/a/71876526/4932305 */
.monaco-editor {
    position: absolute !important;
}
</style>
