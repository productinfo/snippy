<script setup>
import { computed } from 'vue'

const props = defineProps({
    binaryFile: { type: Object, required: true }
})

const isImage = computed(() => /\.(png|jpe?g|gif|webp|svg)$/i.test(props.binaryFile.filename))
const isPDF = computed(() => /\.pdf$/i.test(props.binaryFile.filename))
</script>

<template>
    <div style="height:100%; display:flex; flex-direction:column; min-height:0;">
        <div v-if="isImage" style="flex:1 1 0; min-height:0; display:flex; align-items:center; justify-content:center; overflow:auto; padding:1rem;">
        <img :src="binaryFile.url" :alt="binaryFile.filename" style="width:100%; height:100%; max-width:100%; max-height:100%; object-fit:contain;" />
        </div>
        <div v-else-if="isPDF" style="flex:1 1 0; min-height:0; display:flex; overflow:auto;">
            <object :data="binaryFile.url"
                    type="application/pdf"
                    style="width:100%; height:100%; flex:1; border:none;">
                <div style="margin:auto; text-align:center; padding:1rem;">
                    <div style="font-size:0.9rem; margin-bottom:0.75rem;">PDF preview isn't available in your browser.</div>
                    <a :href="binaryFile.url" download style="text-decoration:none; color:#36af8d;">Download {{ binaryFile.filename }}</a>
                </div>
            </object>
        </div>
        <div v-else style="flex:1 1 0; min-height:0; display:flex; align-items:center; justify-content:center; padding:1rem; text-align:center; overflow:auto;">
            <div>
                <div style="font-size:0.9rem; margin-bottom:0.75rem;">Binary file cannot be previewed.</div>
                <a :href="binaryFile.url" download style="text-decoration:none; color:#36af8d;">Download {{ binaryFile.filename }}</a>
            </div>
        </div>
        <div style="border-top:1px solid #333; padding:0.4rem 0.7rem; font-size:0.7rem; opacity:0.7;">{{ binaryFile.filename }}</div>
    </div>
</template>
